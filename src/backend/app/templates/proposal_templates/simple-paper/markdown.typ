// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/simple-paper/simplepaper.typ": project
#let render-document(title: "", authors: (), body) = {
  show: project.with(title: title, authors: authors.map(name => (name: name)))
  set heading(numbering: none)
  body
}
