"""Derive small, complete font subsets from the supplied daily-video fonts."""
from pathlib import Path
from fontTools import subset
R=Path(__file__).resolve().parents[1]
text=''.join(chr(c) for c in range(32,127))+'←→↑↓×÷… ≥≤✓✗'
for folder in ['components','scenes']:
 for p in (R/folder).rglob('*.tsx'): text+=p.read_text()
text+=(R/'文案.md').read_text()
for source,target in [('方正黑体简体.ttf','heiti-subset.ttf'),('方正书宋简体.ttf','song-subset.ttf'),('Montserrat-Medium.ttf','montserrat-subset.ttf')]:
 options=subset.Options();options.name_IDs=['*'];options.layout_features=['*']
 font=subset.load_font(str(R/'assets/fonts'/source),options)
 worker=subset.Subsetter(options=options);worker.populate(text=text);worker.subset(font)
 subset.save_font(font,str(R/'assets/fonts'/target),options)
 print(target,len(font.getBestCmap()),'characters')
