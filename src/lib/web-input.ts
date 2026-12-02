/**
 * `<input type="date">` works in the user's local calendar day. Converting
 * through `toISOString()` shifts the day for anyone west/east of UTC (an
 * evening entry would show tomorrow), so values are built from local fields.
 */
export function toLocalDateInputValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Local midnight of a `YYYY-MM-DD` input value. */
export function fromLocalDateInputValue(value: string): Date {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error('Invalid date input value');
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

interface PickerInput {
  showPicker?: () => void;
  focus?: () => void;
  click?: () => void;
}

/**
 * Open a native date/time picker. `showPicker()` is missing in older browsers
 * and throws without a user activation or inside cross-origin frames; fall
 * back to focusing and clicking the input. Returns whether `showPicker` ran.
 */
export function openInputPicker(input: PickerInput | null | undefined): boolean {
  if (!input) return false;
  if (typeof input.showPicker === 'function') {
    try {
      input.showPicker();
      return true;
    } catch {
      // Fall through to the focus/click fallback.
    }
  }
  input.focus?.();
  input.click?.();
  return false;
}
