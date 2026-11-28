import type { PhotoRejection } from '@contracts/types';

export type RejectionListProps = {
  rejections: readonly PhotoRejection[];
};

/**
 * Displays friendly, jargon-free single-sentence explanations for unusable photos.
 */
export function RejectionList({ rejections }: RejectionListProps) {
  if (rejections.length === 0) return null;

  return (
    <section aria-label="Skipped photos">
      <h2 className="intake-heading">
        <span aria-hidden="true">⚠ </span>
        {rejections.length === 1
          ? '1 photo could not be used'
          : `${rejections.length} photos could not be used`}
      </h2>
      <ul className="intake-rejection-list">
        {rejections.map((item, idx) => (
          <li key={`${item.fileName}-${idx}`} className="intake-rejection-item">
            <span className="intake-rejection-name">⚠ {item.fileName}</span>
            <span>{item.userMessage}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
