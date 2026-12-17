// Title text stays literal. Limit its measure on overflow to avoid a short last line.
#let document-title(title) = {
  set par(justify: false, first-line-indent: 0pt, leading: 0.87em)
  set text(size: 18pt, weight: "bold")
  align(center, layout(area => {
    let natural = measure(title).width
    let lines = calc.max(1, calc.ceil(natural / area.width))
    let target = calc.min(area.width, natural / lines + 18pt)
    block(width: target, title)
  }))
}

// Neutral presentation. Authored headings and content determine the structure.
#let research-document(title: "", authors: (), body) = {
  set document(title: title, author: authors)
  set page(paper: "a4", margin: (x: 2.5cm, y: 2.5cm), numbering: "1")
  set text(font: ("TeX Gyre Termes", "Noto Serif CJK SC"), size: 12pt, lang: "zh", region: "cn", hyphenate: false)
  set par(justify: true, leading: 0.9375em, spacing: 1.21em)
  set heading(numbering: none)
  show heading: it => block(above: 16pt, below: 11pt, sticky: true, breakable: false)[
    #set par(first-line-indent: 0pt)
    #set text(weight: "bold", size: if it.level == 1 { 16pt } else if it.level == 2 { 14pt } else { 12pt })
    #it.body
  ]
  if title != "" {
    document-title(title)
    v(0.8em)
  }
  if authors.len() > 0 {
    align(center, authors.join(" · "))
    v(1em)
  }
  set par(first-line-indent: (amount: 2em, all: true))
  show list: set par(first-line-indent: 0pt)
  show enum: set par(first-line-indent: 0pt)
  show quote: set par(first-line-indent: 0pt)
  show table.cell: set par(first-line-indent: 0pt)
  show table: set text(size: 10pt)
  body
}
