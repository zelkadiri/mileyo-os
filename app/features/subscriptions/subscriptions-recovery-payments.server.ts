import { canonicalShopifyOrderId } from "../../utils/shopifyIds.server";
import {
  AMOUNT_RELIABILITY,
  extractNetCollectedFromShopifyPayment,
  type CollectedOrderAmount,
} from "./subscriptions-recovery-amount";

type ShopifyAdminGraphql = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

const orderPaymentsQuery = `#graphql
  query MileyoRecoveryOrderNetPayments($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order {
        id
        netPaymentSet {
          shopMoney {
            amount
            currencyCode
          }
        }
      }
    }
  }
`;

const unknownPayment = (): CollectedOrderAmount => ({
  amount: null,
  currency: null,
  reason: "shopify_net_payment_unavailable",
  reliability: AMOUNT_RELIABILITY.UNKNOWN,
});

export const fetchShopifyOrderNetPayments = async ({
  admin,
  orderIds,
}: {
  admin: ShopifyAdminGraphql;
  orderIds: string[];
}): Promise<Map<string, CollectedOrderAmount>> => {
  const unique = [
    ...new Set(
      orderIds
        .map((orderId) => canonicalShopifyOrderId(orderId))
        .filter((orderId): orderId is string => Boolean(orderId)),
    ),
  ];
  const payments = new Map<string, CollectedOrderAmount>();
  if (unique.length === 0) return payments;

  try {
    const response = await admin.graphql(orderPaymentsQuery, {
      variables: {
        ids: unique.map((orderId) => `gid://shopify/Order/${orderId}`),
      },
    });
    const json = (await response.json()) as {
      data?: {
        nodes?: Array<{
          id?: string | null;
          netPaymentSet?: {
            shopMoney?: { amount?: string | null; currencyCode?: string | null };
          } | null;
        } | null>;
      };
    };
    for (const node of json.data?.nodes ?? []) {
      const canonical = canonicalShopifyOrderId(node?.id);
      if (!canonical) continue;
      payments.set(
        canonical,
        extractNetCollectedFromShopifyPayment({
          currency: node?.netPaymentSet?.shopMoney?.currencyCode,
          netPayment: node?.netPaymentSet?.shopMoney?.amount,
        }),
      );
    }
  } catch {
    return new Map();
  }

  for (const orderId of unique) {
    if (!payments.has(orderId)) {
      payments.set(orderId, unknownPayment());
    }
  }
  return payments;
};
