// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/templates/acl/lib.typ": acl
#let render-document(title: "", authors: (), body) = {
  set bibliography(style: "/styles/templates/acl/association-for-computational-linguistics.csl")
  show: acl.with(title: title, authors: authors.map(name => (name: name, affiliation: [], email: "")), anonymous: authors.len() == 0)
  set heading(numbering: none)
  body
}
