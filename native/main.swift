import AppKit
import ImageIO
import Photos

// Each launch emits exactly one JSON value. Only "authorize" can request access.
func finish<Value: Encodable>(_ value: Value) -> Never {
    let data = (try? JSONEncoder().encode(value)) ?? Data(#"{"error":"Encoding failed."}"#.utf8)
    FileHandle.standardOutput.write(data)
    exit(0)
}

func statusName(_ status: PHAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .authorized: return "authorized"
    case .limited: return "limited"
    @unknown default: return "restricted"
    }
}

func visibleOptions() -> PHFetchOptions {
    let options = PHFetchOptions()
    options.includeHiddenAssets = false
    options.includeAllBurstAssets = false
    return options
}

func identifier(_ object: PHObject) -> String {
    String(object.localIdentifier.prefix { $0 != "/" })
}

func visible(_ asset: PHAsset) -> Bool {
    !asset.isHidden && (asset.mediaType == .image || asset.mediaType == .video)
}

func originalName(_ asset: PHAsset) -> String? {
    #if compiler(>=6.4)
    if #available(macOS 27, *) { return asset.extendedMetadata.originalFilename }
    #endif
    let type: PHAssetResourceType = asset.mediaType == .video ? .video : .photo
    return PHAssetResource.assetResources(for: asset).first { $0.type == type }?.originalFilename
}

struct Media: Encodable {
    let id, filename, kind: String
    var caption, keywords: String?
    let taken, added, duration: Double
    let favorite, screenshot, live, width, height: Int

    init(_ asset: PHAsset) {
        id = identifier(asset)
        filename = originalName(asset) ?? id
        #if compiler(>=6.4)
        if #available(macOS 27, *) {
            let metadata = asset.extendedMetadata
            caption = metadata.caption
            keywords = metadata.keywords.isEmpty ? nil : metadata.keywords.joined(separator: ", ")
        }
        #endif
        kind = asset.mediaType == .video ? "video" : "photo"
        var imported: Date?
        #if compiler(>=6.2)
        if #available(macOS 26, *) { imported = asset.addedDate }
        #endif
        taken = (asset.creationDate ?? imported ?? asset.modificationDate)?.timeIntervalSince1970 ?? 0
        added = imported?.timeIntervalSince1970 ?? taken
        duration = asset.duration
        favorite = asset.isFavorite ? 1 : 0
        screenshot = asset.mediaSubtypes.contains(.photoScreenshot) ? 1 : 0
        live = asset.mediaSubtypes.contains(.photoLive) ? 1 : 0
        width = asset.pixelWidth
        height = asset.pixelHeight
    }
}

struct Catalog: Encodable {
    var media: [Media] = []
    var albums: [[String: String]] = []
    var membership: [[String: String]] = []
}

func catalog() -> Catalog {
    var result = Catalog()
    let options = visibleOptions()
    #if compiler(>=6.4)
    if #available(macOS 27, *) { options.prefetchAssetExtendedMetadata = true }
    #endif
    PHAsset.fetchAssets(with: options).enumerateObjects { asset, _, _ in
        if visible(asset) { autoreleasepool { result.media.append(Media(asset)) } }
    }
    let ids = Set(result.media.map(\.id))
    let albums = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil)
    albums.enumerateObjects { album, _, _ in
        let id = identifier(album)
        result.albums.append(["id": id, "name": album.localizedTitle ?? "Untitled"])
        PHAsset.fetchAssets(in: album, options: visibleOptions()).enumerateObjects { asset, _, _ in
            let key = identifier(asset)
            if visible(asset) && ids.contains(key) {
                result.membership.append(["album_id": id, "media_id": key])
            }
        }
    }
    return result
}

// An unfiltered count must not materialize filenames, albums or image data.
func counts() -> [String: Int] {
    let assets = PHAsset.fetchAssets(with: visibleOptions())
    let photos = assets.countOfAssets(with: .image)
    let videos = assets.countOfAssets(with: .video)
    return ["photos": photos, "videos": videos, "total": photos + videos]
}

// Draw fresh pixels. The JPEG encoder never receives the source's GPS or EXIF data.
func sendJPEG(_ input: CGImage?, _ limit: Int) -> Never {
    guard let image = input else { finish(["error": "No local preview is available."]) }
    let scale = min(1, Double(limit) / Double(max(image.width, image.height)))
    let w = max(1, Int((Double(image.width) * scale).rounded()))
    let h = max(1, Int((Double(image.height) * scale).rounded()))
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: space,
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { finish(["error": "Cannot render preview."]) }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let pixels = context.makeImage(),
          let jpeg = NSBitmapImageRep(cgImage: pixels).representation(
            using: .jpeg, properties: [.compressionFactor: 0.84])
    else { finish(["error": "Cannot encode preview."]) }
    finish(["jpeg": jpeg.base64EncodedString()])
}

func thumbnail(_ path: String, _ size: Int) -> Never {
    guard path.hasPrefix("/"),
          let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil)
    else { finish(["error": "Cannot open local image."]) }
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: size
    ]
    sendJPEG(CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary), size)
}

func preview(_ id: String, _ size: Int) -> Never {
    // The identifier suffix is private to PhotoKit. Match the same prefix used by catalog.
    var match: PHAsset?
    PHAsset.fetchAssets(with: visibleOptions()).enumerateObjects { asset, _, stop in
        if visible(asset) && identifier(asset) == id {
            match = asset
            stop.pointee = true
        }
    }
    guard let asset = match else { finish(["error": "Photo or video unavailable."]) }
    let options = PHImageRequestOptions()
    options.version = .current
    options.isNetworkAccessAllowed = false
    options.isSynchronous = true
    options.deliveryMode = .highQualityFormat
    options.resizeMode = .exact
    var image: CGImage?
    // Optimized libraries may only have smaller versions cached on this Mac.
    let sizes = [size] + [1024, 640, 320, 160].filter { $0 < size }
    for edge in sizes {
        PHImageManager.default().requestImage(for: asset, targetSize: CGSize(width: edge, height: edge),
                                             contentMode: .aspectFit, options: options) { result, _ in
            image = result?.cgImage(forProposedRect: nil, context: nil, hints: nil)
        }
        if image != nil { break }
    }
    sendJPEG(image, size)
}

let args = Array(CommandLine.arguments.dropFirst())
let command = args.first ?? ""
let size = Int(args.last ?? "") ?? 0
if command == "preview" || command == "thumbnail" {
    guard args.count == 3, (1...4096).contains(size) else { finish(["error": "Invalid preview arguments."]) }
    if command == "thumbnail" { thumbnail(args[1], size) }
} else if args.count != 1 || !["authorize", "status", "count", "catalog"].contains(command) {
    finish(["error": "Expected status, authorize, count, catalog, preview or thumbnail."])
}

let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
if command == "authorize" && status == .notDetermined {
    let app = NSApplication.shared
    DispatchQueue.main.async {
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { finish(["status": statusName($0)]) }
    }
    app.run()
}
if command == "status" || command == "authorize" { finish(["status": statusName(status)]) }
guard status == .authorized || status == .limited else {
    finish(["status": statusName(status), "error": "Photos Reader needs Photos access."])
}

// Keep the main queue available while PhotoKit serves a synchronous image request.
DispatchQueue.global(qos: .userInitiated).async {
    if command == "count" { finish(counts()) }
    if command == "catalog" { finish(catalog()) }
    preview(args[1], size)
}
dispatchMain()
