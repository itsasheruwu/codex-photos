import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const id = i => 'A0000000-0000-4000-8000-' + String(i).padStart(12, '0');
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

export function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Mock Photos ')));
  mkdirSync(join(root,'database'));
  mkdirSync(join(root,'originals','A'), {recursive:true});
  const file = join(root,'database','Photos.sqlite');
  const database = new DatabaseSync(file);
  database.exec(`
    CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZFILENAME TEXT, ZDIRECTORY TEXT,
      ZKIND INTEGER, ZKINDSUBTYPE INTEGER, ZDATECREATED REAL, ZADDEDDATE REAL, ZFAVORITE INTEGER,
      ZWIDTH INTEGER, ZHEIGHT INTEGER, ZDURATION REAL, ZHIDDEN INTEGER, ZTRASHEDSTATE INTEGER,
      ZVISIBILITYSTATE INTEGER, ZADJUSTMENTSSTATE INTEGER);
    CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZASSET INTEGER,
      ZORIGINALFILENAME TEXT, ZTITLE TEXT, ZASSETDESCRIPTION INTEGER);
    CREATE TABLE ZASSETDESCRIPTION (Z_PK INTEGER PRIMARY KEY, ZLONGDESCRIPTION TEXT);
    CREATE TABLE ZGENERICALBUM (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZTITLE TEXT, ZKIND INTEGER, ZTRASHEDSTATE INTEGER);
    CREATE TABLE Z_42ASSETS (Z_42ALBUMS INTEGER, Z_8ASSETS INTEGER);
    CREATE TABLE ZKEYWORD (Z_PK INTEGER PRIMARY KEY, ZTITLE TEXT);
    CREATE TABLE Z_1KEYWORDS (Z_1ASSETATTRIBUTES INTEGER, Z_51KEYWORDS INTEGER);
    INSERT INTO ZKEYWORD VALUES(1,'Trail');
    INSERT INTO Z_1KEYWORDS VALUES(1,1);
    INSERT INTO ZADDITIONALASSETATTRIBUTES VALUES
      (1,1,'Sun_100%.png','Café',1), (2,2,'Video.mov',NULL,NULL), (3,3,'Screen.png',NULL,NULL),
      (4,4,'Private.png',NULL,NULL), (5,5,'Trashed.png',NULL,NULL), (6,6,'Invisible.png',NULL,NULL);
    INSERT INTO ZASSETDESCRIPTION VALUES (1,'blue sky');
    INSERT INTO ZGENERICALBUM VALUES(1,'a1','Café',2,0),(2,'a2','Cafe',2,0),(3,'a3','Deleted',2,1),(4,'a4','Internal',99,0);
    INSERT INTO Z_42ASSETS VALUES(1,1),(1,2),(1,4),(1,5),(1,6),(2,2),(3,1),(4,1);`);
  const stmt = database.prepare('INSERT INTO ZASSET VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const epoch = Date.parse('2024-03-01T12:00:00Z') / 1000 - 978307200;
  for (let i = 1; i <= 6; i++) {
    stmt.run(i, id(i), id(i) + (i === 2 ? '.mov' : '.png'), 'A', +(i === 2), [0,2,0,10][i] || 0,
      epoch + (i === 3 ? 86400 : 0), epoch + i, +(i === 1), 200, 150, i === 2 ? 5.25 : 0,
      +(i === 4), +(i === 5), +(i === 6), +(i === 3));
  }
  database.close();
  for (const i of [1,3,4]) writeFileSync(join(root,'originals','A', id(i) + '.png'), png);
  return { root, file };
}
