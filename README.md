# kelseydoubleu.github.io

Portfolio site for Kelsey Wang.

- `index.html`, `about.html`, `work/*.html` are generated. Edit `_src/content.py`, then run `python3 _src/build.py` from the repo root (needs Pillow for image sizes, optional).
- `img/` holds the web images (JPG, max 2000px).
- `book/` is the flipbook viewer: `index.html` (shell), `flipbook.js` (WebGL page-turn), `flipbook.css`.
  It shows pre-rendered page images from `book/pages/`. **After replacing `book/portfoliofile.pdf`, run
  `python3 _src/build_book.py`** (needs poppler and Pillow) to regenerate them. If you forget, the viewer
  notices the PDF changed and draws the PDF directly instead, which is correct but slower.
- `portfolio/` keeps the old link `kelseydoubleu.github.io/portfolio/` working as a viewer-only page. It still runs the previous single-file viewer and loads `book/portfoliofile.pdf`. To move it to the new viewer, copy `book/index.html` there and prefix `flipbook.css`, `flipbook.js` and `portfoliofile.pdf` with `../book/`.
