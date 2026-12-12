// Versioned Markdown entry adapter; metadata is supplied as literal values.
#import "/styles/nsfc-proposal.typ": nsfc-proposal
#let render-document(title: "", authors: (), body) = {
  show: nsfc-proposal.with(title: title)
  set heading(numbering: none)
  body
}
