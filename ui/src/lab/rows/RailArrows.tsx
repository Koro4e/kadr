import { ArrowLeft, ArrowRight } from "lucide-react";

type RailArrowsProps = {
  className: string;
  label: string;
  canPrev: boolean;
  canNext: boolean;
  onPrev: () => void;
  onNext: () => void;
};

export function RailArrows({ className, label, canPrev, canNext, onPrev, onNext }: RailArrowsProps) {
  return (
    <div className={className} role="group" aria-label={`Листать: ${label}`}>
      <button type="button" className="rw-arrow" onClick={onPrev} disabled={!canPrev} aria-label={`Назад: ${label}`}>
        <ArrowLeft size={17} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <button type="button" className="rw-arrow" onClick={onNext} disabled={!canNext} aria-label={`Вперёд: ${label}`}>
        <ArrowRight size={17} strokeWidth={1.8} aria-hidden="true" />
      </button>
    </div>
  );
}
