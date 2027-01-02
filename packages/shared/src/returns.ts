import { usesFixedRate } from './schemas/accounting';

type Amounts = {
  qty: number; lineTotal: number; discount?: number;
  cgst: number; sgst: number; igst: number;
};

export function grossLineAmount(line: Amounts & { rate: number; isFixedRate?: boolean }) {
  return usesFixedRate(line) ? line.rate : Math.round(line.rate * line.qty);
}

// Allocate from the actual remainder, including after an earlier note is voided.
// The last portion receives every remaining paisa of each original component.
export function priceReturnLine(
  source: Amounts & { rate: number; isFixedRate?: boolean },
  prior: Amounts[], qty: number,
) {
  const remaining = Number((source.qty - prior.reduce((sum, l) => sum + l.qty, 0)).toFixed(3));
  if (!Number.isFinite(qty) || qty < 0 || qty !== Number(qty.toFixed(3)) || qty > remaining) {
    throw new Error('Return quantity exceeds the remaining quantity or has more than three decimal places.');
  }
  const net = (l: Amounts) => l.lineTotal - l.cgst - l.sgst - l.igst;
  const part = (get: (l: Amounts) => number) => {
    const balance = get(source) - prior.reduce((sum, l) => sum + get(l), 0);
    if (!Number.isSafeInteger(balance) || balance < 0) throw new Error('Prior returns exceed the original amount.');
    return qty === 0 ? 0 : qty === remaining ? balance : Math.round(balance * qty / remaining);
  };
  const taxable = part(net);
  const discount = part(l => l.discount ?? 0);
  const cgst = part(l => l.cgst);
  const sgst = part(l => l.sgst);
  const igst = part(l => l.igst);
  const gross = taxable + discount;
  const isFixedRate = usesFixedRate(source) || Math.round(qty * source.rate) !== gross;
  return {
    qty, remaining, taxable, discount, cgst, sgst, igst, isFixedRate,
    rate: isFixedRate ? gross : source.rate, lineTotal: taxable + cgst + sgst + igst,
  };
}

export function returnRoundOff(source: { total: number; roundOff?: number },
  prior: { total: number; roundOff?: number }[], amount: number) {
  const balance = source.total - prior.reduce((sum, note) => sum + note.total, 0);
  const rounding = (source.roundOff ?? 0) - prior.reduce((sum, note) => sum + (note.roundOff ?? 0), 0);
  const unrounded = balance - rounding;
  if (amount === unrounded) return rounding;
  return unrounded > 0 ? Math.round(rounding * amount / unrounded) : 0;
}
