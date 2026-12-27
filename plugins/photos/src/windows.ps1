# Windows PowerShell 5.1. Only scan local, non-virtual Pictures files. Do not
# follow junctions or open cloud placeholders while enumerating the library.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = $env:PHOTOS_PICTURES_DIR
if (!$root) {
    $root = [Environment]::GetFolderPath('MyPictures', 'DoNotVerify')
}
if ($root -notmatch '^[A-Za-z]:\\[^:]+$') { throw 'A local Pictures folder is required.' }
$root = [IO.Path]::GetFullPath($root).TrimEnd('\')
if ($root.Length -lt 4 -or [IO.DriveInfo]::new($root.Substring(0, 3)).DriveType -notin 'Fixed','Removable') {
    throw 'The Pictures folder must be on a local drive.'
}

# Hidden, system, reparse point, offline, recall on open, recall on data access.
$exclude = 0x2 -bor 0x4 -bor 0x400 -bor 0x1000 -bor 0x40000 -bor 0x400000
function Test-PicturePath([string]$path) {
    $current = $path.Substring(0, 3)
    foreach ($part in $path.Substring(3).Split('\')) {
        if (!$part -or $part.StartsWith('.') -or $part -eq '$Recycle.Bin' -or $part.Contains(':')) { return $false }
        $current = [IO.Path]::Combine($current, $part)
        if ([IO.File]::GetAttributes($current) -band $exclude) { return $false }
    }
    return $true
}

# Win32 filenames cannot contain tabs or newlines.
function Write-PictureEntry([IO.FileInfo]$item) {
    $modified = [DateTimeOffset]::new($item.LastWriteTimeUtc).ToUnixTimeMilliseconds()
    $created = [DateTimeOffset]::new($item.CreationTimeUtc).ToUnixTimeMilliseconds()
    [Console]::WriteLine([string]::Join([char]9, [string[]]@($item.FullName, $item.Length, $modified, $created)))
}

if (!(Test-PicturePath $root)) { throw 'The Pictures folder is not a visible local directory.' }
$media = '^\.(jpe?g|png|gif|tiff?|bmp|webp|heic|heif|avif|dng|mp4|m4v|mov|wmv|avi|mkv|webm)$'
if ($env:PHOTOS_ACTION -eq 'scan') {
    $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $pending.Push([IO.DirectoryInfo]::new($root))
    while ($pending.Count) {
        $folder = $pending.Pop()
        try { $children = $folder.GetFileSystemInfos() }
        catch { if ($folder.FullName -eq $root) { throw }; continue }
        foreach ($child in $children) {
            if (($child.Attributes -band $exclude) -or $child.Name.StartsWith('.') -or $child.Name -eq '$Recycle.Bin') { continue }
            if ($child -is [IO.DirectoryInfo]) { $pending.Push($child) }
            elseif ($child.Extension -match $media -and $child.Length -gt 0) { Write-PictureEntry $child }
        }
    }
    return
}

# Recheck containment and every ancestor immediately before resolving or decoding.
$file = [IO.Path]::GetFullPath($env:PHOTOS_FILE)
if (!$file.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -or !(Test-PicturePath $file)) {
    throw 'File is outside the local library.'
}
$item = [IO.FileInfo]::new($file)
if (!$item.Exists -or $item.Extension -notmatch $media) { throw 'Not a media file.' }
if ($env:PHOTOS_ACTION -eq 'check') { Write-PictureEntry $item; return }
$size = [int]$env:PHOTOS_SIZE
if ($env:PHOTOS_ACTION -ne 'preview' -or $size -lt 1 -or $size -gt 4096 -or $item.Length -gt 256MB) {
    throw 'Invalid preview request.'
}

# Decode to a fresh pixel surface so no original EXIF or GPS is encoded.
Add-Type -AssemblyName PresentationCore
$stream = $item.OpenRead()
try {
    $options = [Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile
    $frame = [Windows.Media.Imaging.BitmapDecoder]::Create($stream, $options, 'None').Frames[0]
    $w = $frame.PixelWidth
    $h = $frame.PixelHeight
    if (([long]$w * $h) -gt 180000000) { throw 'Image is too large.' }
    $orientation = 1
    foreach ($tag in '/app1/ifd/{ushort=274}', '/ifd/{ushort=274}') {
        try {
            $value = $frame.Metadata.GetQuery($tag)
            if ($value) { $orientation = [int]$value; break }
        } catch {}
    }
    $stream.Position = 0
    $image = [Windows.Media.Imaging.BitmapImage]::new()
    $image.BeginInit()
    $image.StreamSource = $stream
    $image.CreateOptions = $options
    $image.CacheOption = 'OnLoad'
    if ($w -ge $h) { $image.DecodePixelWidth = [Math]::Min($size, $w) }
    else { $image.DecodePixelHeight = [Math]::Min($size, $h) }
    $image.EndInit()

    $transform = [Windows.Media.TransformGroup]::new()
    if ($orientation -in 2,4,5,7) { $transform.Children.Add([Windows.Media.ScaleTransform]::new(-1, 1)) }
    $angle = switch ($orientation) { 3 {180} 4 {180} 5 {270} 6 {90} 7 {90} 8 {270} default {0} }
    if ($angle) { $transform.Children.Add([Windows.Media.RotateTransform]::new($angle)) }
    if ($transform.Children.Count) { $image = [Windows.Media.Imaging.TransformedBitmap]::new($image, $transform) }
    $pixels = [Windows.Media.Imaging.WriteableBitmap]::new($image)
    $jpeg = [Windows.Media.Imaging.JpegBitmapEncoder]::new()
    $jpeg.QualityLevel = 84
    $jpeg.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($pixels))
    $output = [IO.MemoryStream]::new()
    $jpeg.Save($output)
    [Console]::WriteLine([Convert]::ToBase64String($output.ToArray()))
} finally {
    $stream.Dispose()
}
