/**
 * The print document's stylesheet (WI-160). Standalone: literal colours (Testlane's
 * light-theme run status colours from apps/web/src/fresh/styles/fresh.css, pass
 * `--pass` since BUG-248 and BUG-569; Not run is the report's own grey), the
 * system font stack, no external file, so the report prints offline.
 *
 * Print layout as Testiny's: `@page` margin 1.1cm, the cover alone on page 1,
 * table rows 24pt high, headers repeated on each page, no page numbers.
 */

export const STATUS_COLOURS = {
  pass: '#0F8017',
  fail: '#C50007',
  blocked: '#E4AF03',
  skip: '#4527A0',
  not_run: '#8A96A3',
} as const

export const REPORT_STYLES = `
@page{margin:1.1cm}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff}
body{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#141B24;font-size:9.5pt;line-height:1.35;-webkit-print-color-adjust:exact;print-color-adjust:exact}
@media screen{body{max-width:21cm;margin:0 auto;padding:1.1cm}.cover{border-bottom:1px dashed #C9D1DB;margin-bottom:1.1cm}}
a{color:#0B5CAD;text-decoration:none}
.cover{position:relative;height:25cm;display:flex;flex-direction:column;break-after:page;page-break-after:always}
.cover-top{display:flex;justify-content:flex-end;min-height:33px}
.cover-org{font-size:14pt;font-weight:600;color:#3B4756;max-width:9cm;text-align:right}
.cover-main{margin-top:6cm}
.cover-icon{margin-bottom:18pt}
.cover-kicker{font-size:28pt;font-weight:300;color:#3B4756;line-height:1.1}
.cover-kind{font-size:28pt;font-weight:700;line-height:1.1;margin-bottom:28pt}
.cover-lbl{font-size:8pt;text-transform:uppercase;letter-spacing:.06em;color:#6B7785;margin-top:12pt}
.cover-val{font-size:12pt;font-weight:600}
.cover-sub{font-size:10pt;color:#3B4756}
.cover-by{position:absolute;right:0;bottom:0;display:flex;align-items:center;gap:6pt;font-size:9pt;color:#6B7785}
.cover-by b{color:#141B24;font-size:11pt}
.doc-hd{display:flex;justify-content:space-between;align-items:flex-end;gap:12pt;border-bottom:1.5px solid #141B24;padding-bottom:5pt;margin-bottom:12pt}
.doc-hd .proj{font-size:8.5pt;color:#6B7785}
.doc-hd .ttl{font-size:16pt;font-weight:700}
.doc-hd .by{font-size:8pt;color:#6B7785;white-space:nowrap}
.status-box{border:1px dashed #8A96A3;border-radius:3pt;padding:7pt 10pt;margin:10pt 0;font-size:10pt}
.desc{white-space:pre-wrap;margin:8pt 0;font-size:9.5pt}
.desc-lbl{font-size:8pt;text-transform:uppercase;letter-spacing:.06em;color:#6B7785;margin-top:10pt}
.summary{display:flex;align-items:center;gap:28pt;margin:14pt 0 8pt;break-inside:avoid}
.donut{text-align:center;width:140pt}
.donut-cap{font-size:9pt;color:#3B4756;margin-top:4pt}
table.lg{border-collapse:collapse}
table.lg td{height:20pt;padding:1pt 6pt;font-size:9.5pt}
.pct{display:inline-block;min-width:36pt;text-align:center;padding:1pt 4pt;border-radius:3pt;color:#fff;font-size:8pt;font-weight:600}
h1.run-h{font-size:15pt;margin:0 0 2pt}
.run-created{font-size:9pt;color:#6B7785;margin-bottom:6pt}
.run-section{break-before:page;page-break-before:always}
h2{font-size:11.5pt;margin:18pt 0 5pt;break-after:avoid;page-break-after:avoid}
table.t{width:100%;border-collapse:collapse;margin:2pt 0 10pt}
table.t thead{display:table-header-group}
table.t>thead>tr>th{text-align:left;font-weight:600;font-size:8pt;color:#3B4756;border-bottom:1px solid #8A96A3;padding:3pt 6pt}
table.t>tbody>tr>td{height:24pt;border-bottom:1px solid #E3E8EE;padding:2pt 6pt;font-size:9pt;vertical-align:middle}
table.t>tbody>tr{break-inside:avoid;page-break-inside:avoid}
table.t>tbody>tr>td.ic{width:18pt;padding-right:0}
table.t>tbody>tr>td.id{white-space:nowrap;width:1%}
table.t>tbody>tr>td.nw{white-space:nowrap}
tr.folder>td{background:#F2F4F7;font-weight:600;height:20pt}
tr.folder svg{vertical-align:-2px;margin-right:4pt}
table.t>tbody>tr.sub-row{break-inside:auto;page-break-inside:auto}
tr.folder{break-after:avoid;page-break-after:avoid}
table.t>tbody>tr.sub-row>td{border-bottom:1px solid #E3E8EE;height:auto;padding:0 6pt 6pt 24pt}
.sub{border:1px solid #D5DDE6;border-radius:3pt;padding:4pt 6pt;margin-top:4pt;break-inside:avoid;page-break-inside:avoid}
.sub-t{font-size:8pt;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:#3B4756;margin-bottom:2pt}
.sub table{width:100%;border-collapse:collapse}
.sub th{text-align:left;font-weight:600;font-size:7.5pt;color:#6B7785;padding:1pt 4pt}
.sub td{font-size:8.5pt;padding:2pt 4pt;border-top:1px solid #EEF1F4;vertical-align:top}
.sub .pre{white-space:pre-wrap}
.st{display:inline-flex;align-items:center;gap:3pt;white-space:nowrap}
.st svg,.ic svg{vertical-align:-2px}
.empty{color:#6B7785;font-style:italic;margin:2pt 0 10pt}
.bar{display:block}
`
