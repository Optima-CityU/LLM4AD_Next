// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/neurips/neurips.typ": neurips2025
#let render-document(title: "", authors: (), body) = {
  set bibliography(title: "References", style: "ieee")
  show: neurips2025.with(title: title, authors: (authors.map(name => (name: name, affl: ())), (:)), accepted: none, aux: (font: (family: "TeX Gyre Termes")))
  set heading(numbering: none)
  body
}
