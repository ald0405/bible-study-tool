"""Local verse commentary from pinned public-domain CrossWire modules."""
import hashlib
import html
import json
import re
import sqlite3
import struct
import zlib
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile

DATA = Path(__file__).resolve().parent / "data"
CACHE = DATA / "cache" / "commentaries"
DB = CACHE / "commentary.db"
MODULES = {
    "CalvinCommentaries": ("Calvin", "<IIH", "df66fc8c03537499ad006d069481d2c95b600887cdbd6ce75ec5d264b573192a"),
    "TDavid": ("Spurgeon", "<III", "d0081cba094f399ceb95f372e13068a4d76814de4529bc6794eab0f2ed6e89cc"),
}


def clean(fragment):
    fragment = re.sub(r'<(?:div|lb|title)\b[^>]*>', '\n', fragment)
    plain = html.unescape(re.sub('<[^>]*>', '', fragment))
    return '\n\n'.join(line.strip() for line in plain.splitlines() if line.strip())


def psalm_notes(chapter, size, raw):
    marker = rb'<div annotateRef="Bible:Ps\.' + str(chapter).encode() + rb'\.(\d+)[^"]*"[^>]*sID="([^"]+)"[^>]*>'
    for match in re.finditer(marker, raw):
        verse = int(match[1])
        stop = raw.find(b'eID="' + match[2] + b'"', match.end())
        if stop > 0 and 1 <= verse <= size:
            text = clean(raw[match.end():raw.rfind(b'<', match.end(), stop)].decode())
            if text:
                yield "PSA", chapter, verse, verse, text


def treasury(chapter, size, text):
    # Exclude the anthology of other writers following Spurgeon's exposition.
    if chapter == 119:
        for section in text.split("EXPOSITION")[1:]:
            note = section.partition("EXPLANATORY NOTES")[0].strip(". \n")
            marker = re.match(r"Ver\. (\d+)\.", note)
            if marker:
                verse = int(marker[1])
                yield "PSA", chapter, verse, verse, note
        return
    exposition = text.partition("EXPLANATORY NOTES")[0].partition("EXPOSITION")[2]
    markers = list(re.finditer(r'(?im)^verses? (\d+)(?:[-–](\d+))?[. ]', exposition))
    for i, marker in enumerate(markers):
        first, last = int(marker[1]), int(marker[2] or marker[1])
        stop = markers[i+1].start() if i+1 < len(markers) else len(exposition)
        if 1 <= first <= last <= size:
            yield "PSA", chapter, first, last, exposition[marker.start():stop].strip()


def entries(archive, module, layout):
    counts = json.loads((DATA / "kjv_counts.json").read_text())
    books = json.loads((DATA / "books.json").read_text())
    for testament, canon in (("ot", books[:39]), ("nt", books[39:])):
        prefix = f"modules/comments/zcom/{module.lower()}/{testament}.bz"
        blocks = list(struct.iter_unpack("<III", archive.read(prefix + "s")))
        if not blocks:
            continue
        compressed = archive.read(prefix + "z")
        records = list(struct.iter_unpack(layout, archive.read(prefix + "v")))
        # SWORD reserves two introduction slots, then one per book and chapter.
        index = 2
        loaded = None
        for book in canon:
            index += 1
            for chapter, size in enumerate(counts[book["id"]], 1):
                index += 1
                verse = 1
                while verse <= size:
                    record = records[index + verse - 1]
                    block, start, length = record
                    end = verse
                    while end < size and records[index + end] == record:
                        end += 1
                    if length:
                        if loaded != block:
                            pos, n, expected = blocks[block]
                            raw = zlib.decompress(compressed[pos:pos+n])
                            if len(raw) != expected:
                                raise ValueError("Incomplete commentary block")
                            loaded = block
                        if book["id"] != "PSA":
                            text = clean(raw[start:start+length].decode())
                            if text:
                                yield book["id"], chapter, verse, end, text
                        elif module == "TDavid":
                            yield from treasury(chapter, size, clean(raw[start:start+length].decode()))
                        elif verse == 1:
                            # Calvin's SWORD Psalm links often all point to v1.
                            # Read the inner OSIS sections from the full block.
                            yield from psalm_notes(chapter, size, raw)
                    verse = end + 1
                index += size
        if index != len(records):
            raise ValueError("Unexpected verse index length")


def setup():
    import requests
    CACHE.mkdir(parents=True, exist_ok=True)
    draft = DB.with_suffix(".tmp")
    with closing(sqlite3.connect(draft)) as db:
        db.executescript("""
            DROP TABLE IF EXISTS notes;
            CREATE VIRTUAL TABLE notes USING fts5(author UNINDEXED, book UNINDEXED,
              chapter UNINDEXED, first UNINDEXED, last UNINDEXED, body);
        """)
        for module, (author, layout, digest) in MODULES.items():
            path = CACHE / (module + ".zip")
            if not path.exists():
                url = f"https://www.crosswire.org/ftpmirror/pub/sword/packages/rawzip/{module}.zip"
                result = requests.get(url, timeout=90)
                result.raise_for_status()
                if hashlib.sha256(result.content).hexdigest() != digest:
                    raise ValueError(f"Unexpected download for {module}")
                path.write_bytes(result.content)
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                raise ValueError(f"Invalid archive {path}")
            with ZipFile(path) as archive:
                db.executemany("INSERT INTO notes VALUES(?,?,?,?,?,?)",
                               ((author, *row) for row in entries(archive, module, layout)))
            print(author, db.execute("SELECT count(*) FROM notes WHERE author=?", (author,)).fetchone()[0])
        db.commit()
    draft.replace(DB)


def lookup(ref=None, query=None):
    if not DB.exists():
        return {"installed": False, "entries": []}
    with closing(sqlite3.connect(DB)) as db:
        db.row_factory = sqlite3.Row
        if query:
            phrase = '"' + query.replace('"', '""') + '"'
            rows = db.execute("""SELECT author,book,chapter,first,last,
                snippet(notes,5,'','','…',24) AS body FROM notes
                WHERE notes MATCH ? ORDER BY rank LIMIT 25""", (phrase,))
        else:
            rows = db.execute("""SELECT * FROM notes WHERE book=? AND chapter=?
                AND first<=? AND last>=? ORDER BY author""",
                (ref["book_id"], ref["chapter"], ref["verse_start"], ref["verse_start"]))
        return {"installed": True, "entries": [dict(row) for row in rows]}


if __name__ == "__main__":
    setup()
