// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/iclr/iclr.typ": iclr
#let render-document(title: "", authors: (), body) = {
  set bibliography(title: "References", style: "/styles/templates/iclr/iclr.csl")
  let people = if authors.len() == 0 { ((names: (text(""),)),) } else { authors.map(name => (names: (text(name),))) }
  show: iclr.with(title: title, authors: people, accepted: none, aux: (font: (family: "TeX Gyre Termes")))
  set heading(numbering: none)
  body
}
