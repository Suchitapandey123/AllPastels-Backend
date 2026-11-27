/**
 * Shared address validation.
 *
 * The checkout address rules are intentionally permissive (state and phone are
 * optional) to keep legacy/guest orders valid. Address-book entries are
 * stricter because the customer is explicitly saving a reusable destination.
 */

interface AddressRule {
  required: boolean;
  max: number;
  pattern?: RegExp;
}

export type AddressValues = Record<string, string>;

export type AddressValidationResult =
  | { error: string }
  | { values: AddressValues };

const SHIPPING_ADDRESS_RULES: Record<string, AddressRule> = {
  fullName: { required: true, max: 100 },
  line1: { required: true, max: 200 },
  line2: { required: false, max: 200 },
  city: { required: true, max: 100 },
  state: { required: false, max: 100 },
  postalCode: { required: true, max: 20, pattern: /^[A-Za-z0-9][A-Za-z0-9\- ]*$/ },
  country: { required: true, max: 60 },
  phone: { required: false, max: 20, pattern: /^[+]?[0-9()\- ]*$/ },
};

const ADDRESS_BOOK_RULES: Record<string, AddressRule> = {
  ...SHIPPING_ADDRESS_RULES,
  state: { required: true, max: 100 },
  phone: {
    required: true,
    max: 20,
    pattern: /^[+]?[0-9()\- ]{6,20}$/,
  },
};

function validateAddress(
  address: unknown,
  rules: Record<string, AddressRule>
): AddressValidationResult {
  if (!address || typeof address !== "object" || Array.isArray(address)) {
    return { error: "address object is required" };
  }
  const obj = address as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!rules[key]) {
      return { error: `Unknown address field: ${key}` };
    }
  }
  const values: AddressValues = {};
  for (const [key, rule] of Object.entries(rules)) {
    const raw = obj[key];
    if (
      raw === undefined ||
      raw === null ||
      (typeof raw === "string" && raw.trim() === "")
    ) {
      if (rule.required) {
        return { error: `${key} is required` };
      }
      continue;
    }
    if (typeof raw !== "string") {
      return { error: `${key} must be a string` };
    }
    const trimmed = raw.trim();
    if (trimmed.length > rule.max) {
      return { error: `${key} must be at most ${rule.max} characters` };
    }
    if (rule.pattern && !rule.pattern.test(trimmed)) {
      return { error: `Invalid ${key}` };
    }
    values[key] = trimmed;
  }
  return { values };
}

export function validateShippingAddress(address: unknown): AddressValidationResult {
  return validateAddress(address, SHIPPING_ADDRESS_RULES);
}

export function validateAddressBookAddress(address: unknown): AddressValidationResult {
  return validateAddress(address, ADDRESS_BOOK_RULES);
}

/** Maps a saved Address document to the order shipping-address snapshot. */
export function addressToShippingAddress(address: unknown): AddressValues {
  const a = address as {
    fullName: string;
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode: string;
    country: string;
    phone?: string;
  };
  return {
    fullName: a.fullName,
    line1: a.line1,
    ...(a.line2 ? { line2: a.line2 } : {}),
    city: a.city,
    ...(a.state ? { state: a.state } : {}),
    postalCode: a.postalCode,
    country: a.country,
    ...(a.phone ? { phone: a.phone } : {}),
  };
}
