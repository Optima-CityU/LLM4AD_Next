// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/ieee/lib.typ": ieee
#let render-document(title: "", authors: (), body) = {
  show: ieee.with(title: title, authors: authors.map(name => (name: name)))
  set heading(numbering: none)
  body
}
