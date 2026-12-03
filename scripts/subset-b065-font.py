"""Approved B065 P2 font subset; local artifact only, no stamp/registry/DB."""
import argparse
from pathlib import Path
import hashlib
from fontTools import subset, __version__
from fontTools.ttLib import TTFont
args=argparse.ArgumentParser(description=__doc__)
args.add_argument("source",type=Path)
args.add_argument("output",type=Path)
paths=args.parse_args()
source,output=paths.source,paths.output
if __version__!="4.60.2":
    raise SystemExit("pin fontTools 4.60.2 for exact artifact")
if hashlib.sha256(source.read_bytes()).hexdigest()!='6662480a3f95b4a90c80b189c679617a48adce3a505118a6af63ce5a482b83fa':
    raise SystemExit('source digest mismatch')
def block(start,end):
    codes=set()
    for code in range(start,end+1):
        try: decoded=bytes([code>>8,code&255]).decode('big5')
        except UnicodeDecodeError: continue
        if len(decoded)==1: codes.add(ord(decoded))
    return codes
common=block(0xa440,0xc67e)
secondary=block(0xc940,0xf9d5)
symbols=block(0xa140,0xa3bf)
assert (len(common),len(secondary),len(symbols))==(5401,7652,406)
font=TTFont(source,recalcTimestamp=False)
cmap=set(font.getBestCmap())
coverage=(common|secondary|symbols|set(range(0x20,0x7f))|set(range(0xff01,0xff5f)))&cmap
assert common<=coverage and secondary<=coverage and len(coverage)==13559
options=subset.Options()
options.name_IDs=['*']
options.name_legacy=True
options.name_languages=['*']
options.recalc_timestamp=False
sub=subset.Subsetter(options=options)
sub.populate(unicodes=coverage)
sub.subset(font)
# fontTools retains two mapped aliases sharing requested glyphs. Strip only
# non-requested Unicode cmap aliases, preserving every approved outline.
for table in font["cmap"].tables:
    if table.isUnicode() and hasattr(table,"cmap"):
        table.cmap={cp:glyph for cp,glyph in table.cmap.items() if cp in coverage}
font.save(output,reorderTables=True)
actual=set(TTFont(output,lazy=True).getBestCmap())
assert actual==coverage
assert hashlib.sha256(output.read_bytes()).hexdigest()=="0cf7196012d5d2f1c94e66129d10957aac2d8bec1390cdea202dc8f397994de3"
print(f'coverage={len(actual)} bytes={output.stat().st_size} sha256={hashlib.sha256(output.read_bytes()).hexdigest()}')
