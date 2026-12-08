import { formatPrice } from "./format";

export function Price({ value }) {
  return <span className="price">{formatPrice(value)}</span>;
}
