// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/research-document/research-document.typ": research-document
#let render-document(title: "", authors: (), body) = {
  show: research-document.with(title: title, authors: authors)
  set heading(numbering: none)
  body
}
