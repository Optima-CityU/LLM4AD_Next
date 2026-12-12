// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/icml/icml.typ": icml2025
#let render-document(title: "", authors: (), body) = {
  set bibliography(title: "References", style: "/styles/templates/icml/icml.csl")
  show: icml2025.with(title: title, authors: (authors.map(name => (name: name, affl: ())), (:)), accepted: none, aux: (font-family: "TeX Gyre Termes"))
  set heading(numbering: none)
  body
}
