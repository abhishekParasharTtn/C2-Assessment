import type { FileIssue, IngestionReport } from './types.js';

function issues(title: string, list: FileIssue[]): string[] {
  if (list.length === 0) return [];
  return [
    '',
    `${title} (${list.length}):`,
    ...list.map((issue) => `  - ${issue.file}: ${issue.messages.join('; ')}`),
  ];
}

/**
 * Operator-facing summary. It lists files, doc_ids, versions and counts only: never document
 * text, never API keys. It is not served over the API.
 */
export function formatReport(report: IngestionReport): string {
  const { totals } = report;
  const lines = [
    `Ingestion report (chunking strategy: ${report.strategy})`,
    `  files discovered:   ${report.filesDiscovered}`,
    `  accepted:           ${totals.accepted} (${totals.searchable} searchable, ${totals.superseded} superseded)`,
    `  chunks:             ${totals.chunks}`,
    `  searchable by team: hr=${totals.byTeam.hr} finance=${totals.byTeam.finance} all=${totals.byTeam.all}`,
    `  excluded/rejected/duplicate: ${report.excluded.length}/${report.rejected.length}/${report.duplicates.length}`,
  ];
  if (report.persisted) {
    const p = report.persisted;
    lines.push(
      `  database:           inserted=${p.inserted} updated=${p.updated} unchanged=${p.unchanged} removed=${p.removed} chunks written=${p.chunksWritten} embedded=${p.chunksEmbedded}`,
    );
  }
  lines.push('', 'Documents:');
  for (const doc of report.accepted) {
    lines.push(
      `  - ${doc.docId} v${doc.version} [${doc.team}] ${doc.searchable ? `${doc.chunks} chunks` : 'superseded, not searchable'}`,
    );
  }
  lines.push(...issues('Excluded', report.excluded));
  lines.push(...issues('Rejected', report.rejected));
  lines.push(...issues('Duplicates', report.duplicates));
  if (report.warnings.length > 0) {
    lines.push('', `Warnings (${report.warnings.length}):`);
    for (const warning of report.warnings) lines.push(`  - ${warning.file}: ${warning.message}`);
  }
  return lines.join('\n');
}
