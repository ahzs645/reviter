# Printing Revit sheets with rvt-prt

`npm run rvt:sheets` lists, prints and compares the sheets of a Revit model
through [rvt-prt](https://pypi.org/project/rvt-prt/). rvt-prt is a separate
Python program that you install yourself. Reviter starts it as a separate
process and does not bundle, import or link any of its code.

```
npm run rvt:sheets -- list <model.rvt>
npm run rvt:sheets -- print <model.rvt> <output.pdf> [--format pdf|dwfx|dxf] [--sheet A102 ...]
npm run rvt:sheets -- compare <revit-export.pdf> <rvt-prt-drawing.pdf> [--sheet A102 ...]
```

| Option | Meaning |
| --- | --- |
| `--rvt-prt PATH` | The rvt-prt program. Without it, `RVT_PRT` is used, and failing that `rvt-prt` on the `PATH`. |
| `--sheet NUMBER` | Only this sheet. Repeat the option for several sheets. |
| `--sheet-timeout SECONDS` | Time limit per sheet (default 90). |
| `--memory-limit GB` | Memory limit for rvt-prt (default 4). |

The command:
- Records the model's SHA-256 before and after each run, and fails if the model
  changed.
- Never replaces an existing output.
- Refuses options it does not know.
- Exits with code 3 when rvt-prt is missing or fails, and prints the last lines
  of rvt-prt's error output.

It was tested with rvt-prt 0.2.0. Any other version prints a warning.

## Installing rvt-prt

```bash
python3 -m venv ~/.venvs/rvt-prt
```

```bash
~/.venvs/rvt-prt/bin/pip install rvt-prt==0.2.0
```

```bash
export RVT_PRT=~/.venvs/rvt-prt/bin/rvt-prt
```

## Licence

rvt-prt itself is Apache-2.0. It depends on PyMuPDF, which is
dual-licensed: AGPL-3.0, or a commercial licence from Artifex. Reviter only
runs rvt-prt as a separate program and its own code does not depend on
PyMuPDF. Even so, anyone who offers sheet printing to others through a server
must meet the AGPL-3.0 terms for PyMuPDF (including making that source
available to the server's users) or buy Artifex's licence. Running it on your
own machine raises no such obligation.

## What has been checked

On 2026-12-14, with rvt-prt 0.2.0:

| Model | Result |
| --- | --- |
| Revit Advanced Sample Project (RAC) | `list` took 2.5 s. `print --sheet A102` made a 1.2 MB PDF in 3.6 s (with a warm cache). |
| Revit Architecture School | `list` reports two sheets, A1 Floor Plan and A2 Sections, with their viewports, scales and sheet parameters. |

rvt-prt's prints are its own rendering, not Revit's. Before relying on them,
compare each one with a PDF exported from Revit itself:

```
npm run rvt:sheets -- compare RAC-A102-from-Revit.pdf RAC-A102-rvt-prt.pdf --sheet A102
```

That comparison has not been run yet. It needs PDFs of RAC sheet A102 and
School sheet A1 exported from Revit, and Reviter's samples have none.
