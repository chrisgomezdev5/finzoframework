/** documents.findReadable must enforce the host's tenant, book and user permissions. */
export async function journalWithDocument(book, entryId, session, documents) {
  const journal = await book.entry(entryId);
  if (!journal) return null;
  const record = await documents.findReadable(session, journal.bookId, journal.source);
  const routes = new Map([["invoice", "invoices"], ["receipt", "receipts"]]);
  const route = record && !record.archived && routes.get(record.type);
  const href = route ? `/books/${encodeURIComponent(journal.bookId)}/${route}/${encodeURIComponent(record.id)}` : null;
  return { journal, href };
}
