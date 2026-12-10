/**
 * The one reply used when nothing can be returned: the document does not exist, the section
 * does not exist, OR the document exists but the caller's team may not see it.
 * It never mentions access, permissions or restrictions, and it is a single shared constant
 * so the three cases are byte-identical.
 */
export const GENERIC_NOT_FOUND_MESSAGE =
  "I don't know. I could not find this in the knowledge base.";
