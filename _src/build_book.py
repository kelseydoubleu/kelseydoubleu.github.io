#!/usr/bin/env python3
"""Pre-renders book/portfoliofile.pdf into page images for the flipbook viewer.

Run from the repo root whenever the PDF changes:

    python3 _src/build_book.py

Needs poppler (`pdftoppm`, `pdfinfo`) and Pillow. Writes:

    book/pages/001.jpg ...     large pages (LARGE px on the long side)
    book/pages/s/001.jpg ...   small previews (SMALL px), loaded first
    book/pages/manifest.json   page count, sizes, and the PDF's byte size

The viewer compares the manifest's `pdfBytes` with the live PDF. If they differ
(the PDF was replaced but this script was not re-run), it falls back to drawing
the PDF directly in the browser, so the book is never out of date, only slower.
"""
import json, re, shutil, subprocess, sys, tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / 'book' / 'portfoliofile.pdf'
OUT = ROOT / 'book' / 'pages'
LARGE, SMALL = 1600, 512


def main():
    if not PDF.exists():
        sys.exit(f'missing {PDF}')
    info = subprocess.run(['pdfinfo', str(PDF)], capture_output=True, text=True, check=True).stdout
    count = int(re.search(r'Pages:\s+(\d+)', info).group(1))

    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / 's').mkdir(parents=True)

    sizes = []
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(
            ['pdftoppm', '-png', '-scale-to', str(LARGE), str(PDF), str(Path(tmp) / 'p')],
            check=True,
        )
        rendered = sorted(Path(tmp).glob('p-*.png'), key=lambda p: int(p.stem.split('-')[-1]))
        if len(rendered) != count:
            sys.exit(f'expected {count} pages, rendered {len(rendered)}')
        for i, src in enumerate(rendered, start=1):
            with Image.open(src) as im:
                im = im.convert('RGB')
                im.save(OUT / f'{i:03d}.jpg', quality=84, optimize=True, progressive=True)
                sizes.append([im.width, im.height])
                small = im.copy()
                small.thumbnail((SMALL, SMALL), Image.LANCZOS)
                small.save(OUT / 's' / f'{i:03d}.jpg', quality=72, optimize=True, progressive=True)

    manifest = {'pages': count, 'sizes': sizes, 'pdfBytes': PDF.stat().st_size}
    (OUT / 'manifest.json').write_text(json.dumps(manifest, separators=(',', ':')))
    total = sum(f.stat().st_size for f in OUT.rglob('*.jpg'))
    print(f'{count} pages -> {OUT.relative_to(ROOT)}  ({total / 1e6:.1f} MB)')


if __name__ == '__main__':
    main()
