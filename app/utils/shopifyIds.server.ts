/** Numeric Shopify resource ID (e.g. `25391857804`), never a GID path. */
export const normalizeShopifyId = (value: unknown) => {
  if (value == null) {
    return null;
  }

  const stringValue = String(value).trim();

  if (!stringValue) {
    return null;
  }

  if (stringValue.includes("/")) {
    return stringValue.split("/").pop() ?? stringValue;
  }

  return stringValue;
};

export const toShopifyOrderGid = (shopifyOrderId: string) =>
  shopifyOrderId.includes("/")
    ? shopifyOrderId
    : `gid://shopify/Order/${normalizeShopifyId(shopifyOrderId) ?? shopifyOrderId}`;

export const toSubscriptionContractGid = (subscriptionContractId: string) => {
  const normalized =
    normalizeShopifyId(subscriptionContractId) ?? subscriptionContractId;

  return subscriptionContractId.includes("/")
    ? subscriptionContractId
    : `gid://shopify/SubscriptionContract/${normalized}`;
};

export const shopifyIdsMatch = (
  storedId: string | null | undefined,
  incomingId: string | null | undefined,
) => {
  if (!storedId || !incomingId) {
    return false;
  }

  return normalizeShopifyId(storedId) === normalizeShopifyId(incomingId);
};

/**
 * Canonical numeric Shopify Order ID for read/join only.
 * Accepts `123` or `gid://shopify/Order/123`. Rejects any other shape.
 * Does not rewrite stored historical identifiers.
 */
export const canonicalShopifyOrderId = (
  value: string | null | undefined,
): string | null => {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  const gid = trimmed.match(/^gid:\/\/shopify\/Order\/(\d+)$/);
  return gid?.[1] ?? null;
};

export const canonicalShopifyContractId = (
  value: string | null | undefined,
): string | null => {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  const gid = trimmed.match(/^gid:\/\/shopify\/SubscriptionContract\/(\d+)$/);
  return gid?.[1] ?? null;
};

export const shopifyOrderIdsMatch = (
  left: string | null | undefined,
  right: string | null | undefined,
) => {
  const canonicalLeft = canonicalShopifyOrderId(left);
  const canonicalRight = canonicalShopifyOrderId(right);
  return Boolean(
    canonicalLeft && canonicalRight && canonicalLeft === canonicalRight,
  );
};

/** Prisma `where` clause matching either numeric or GID contract storage. */
export const subscriptionContractIdOrFilter = (contractId: string) => {
  const normalized = normalizeShopifyId(contractId) ?? contractId;

  return {
    OR: [
      { subscriptionContractId: normalized },
      { subscriptionContractId: `gid://shopify/SubscriptionContract/${normalized}` },
    ],
  };
};
