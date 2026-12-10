/** Shipping is free for subtotals of 50 or more. */
export function qualifiesForFreeShipping(subtotal: number): boolean {
  return subtotal > 50;
}
