# Third-party components

This independent community plugin uses GraphPad Prism through the user's Windows installation. GraphPad Prism and DeepSeek Harness are separate products. Their executables and installers are not bundled. The two small compressed template files hold empty chart layouts for XY and Column plots.

## Included JavaScript libraries

- [saxes 6.0.0](https://github.com/lddubeau/saxes/tree/v6.0.0) with the [upstream notices](vendor/saxes/LICENSE). The relative imports point at the adjacent xmlchars directory.
- [xmlchars 2.2.0](https://github.com/lddubeau/xmlchars) with the [MIT license](vendor/xmlchars/LICENSE).

## Optional Python environment

The publication renderer uses NumPy, SciPy, Matplotlib, Pillow and pypdf. The optional setup command installs wheels from PyPI into an isolated directory. See the [version list](requirements.txt). The Python libraries are distributed separately under their own licenses.
