import {
  parseProductShippingDraft,
  productShippingFields,
  productShippingKeys,
  type ProductShippingDraft
} from "../utils/productShipping";

interface Props {
  draft: ProductShippingDraft;
  onChange: (draft: ProductShippingDraft) => void;
}

export function ProductShippingFields({ draft, onChange }: Props) {
  const { errors } = parseProductShippingDraft(draft);

  return (
    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
      {productShippingKeys.map((key) => {
        const { label, unit } = productShippingFields[key];
        const error = errors[key];
        return (
          <div key={key}>
            <label className="block font-medium text-gray-700">
              <span className="mb-1 block">{label}（{unit}）</span>
              <input
                type="number"
                name={key}
                inputMode="decimal"
                min={0}
                step="any"
                value={draft[key]}
                onChange={(event) => onChange({ ...draft, [key]: event.target.value })}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${key}-error` : undefined}
                className="font-mono-tabular w-full rounded-lg border border-gray-200 px-3 py-2 focus:border-blue-500 focus:outline-none aria-invalid:border-rose-500"
              />
            </label>
            {error && <p id={`${key}-error`} className="mt-1 text-rose-700">{error}</p>}
          </div>
        );
      })}
    </div>
  );
}
