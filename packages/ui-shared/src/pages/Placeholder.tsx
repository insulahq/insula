import { FileQuestionMark } from 'lucide-react';

interface PlaceholderProps {
  readonly title: string;
}

/** What both panels show at an address they have no page for. */
export default function Placeholder({ title }: PlaceholderProps) {
  return (
    <div className="flex flex-col items-center justify-center py-20">
      <FileQuestionMark size={48} className="text-gray-300 dark:text-gray-600" aria-hidden="true" />
      <h1 className="mt-4 text-2xl font-bold text-gray-900 dark:text-gray-100">{title}</h1>
      <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">There is no page at this address.</p>
    </div>
  );
}
