export const listStyle = {
  margin: 0,
  paddingLeft: "1.25rem",
} as const;

export const buttonRowStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: "0.5rem",
  marginTop: "0.5rem",
} as const;

export const primaryButtonStyle = {
  background: "#111827",
  border: 0,
  borderRadius: "999px",
  color: "white",
  cursor: "pointer",
  font: "inherit",
  fontWeight: 700,
  padding: "0.65rem 1rem",
} as const;

export const secondaryButtonStyle = {
  background: "#f3f4f6",
  border: "1px solid #d1d5db",
  borderRadius: "999px",
  color: "#111827",
  cursor: "pointer",
  font: "inherit",
  fontWeight: 700,
  padding: "0.65rem 1rem",
} as const;

export const recoveryDevButtonStyle = {
  background: "#9a3412",
  border: 0,
  borderRadius: "999px",
  color: "white",
  cursor: "pointer",
  font: "inherit",
  fontWeight: 700,
  padding: "0.65rem 1rem",
} as const;

export const destructiveButtonStyle = {
  background: "#991b1b",
  border: 0,
  borderRadius: "999px",
  color: "white",
  cursor: "pointer",
  font: "inherit",
  fontWeight: 700,
  padding: "0.65rem 1rem",
} as const;

export const bannerStyle = (variant: "error" | "success" | "warning") =>
  ({
    background:
      variant === "success"
        ? "#dcfce7"
        : variant === "warning"
          ? "#fef3c7"
          : "#fee2e2",
    borderRadius: "12px",
    color:
      variant === "success"
        ? "#166534"
        : variant === "warning"
          ? "#92400e"
          : "#991b1b",
    padding: "12px 16px",
  }) as const;

export const billingWarningColumnStyle = {
  display: "flex",
  flexDirection: "column",
  gap: "0.5rem",
} as const;

export const statusBadgeStyle = (
  variant: "active" | "paused" | "cancelled" | "expired" | "failed" | "other",
) =>
  ({
    background:
      variant === "active"
        ? "#dcfce7"
        : variant === "paused"
          ? "#fef3c7"
          : variant === "cancelled"
            ? "#f3f4f6"
            : variant === "expired"
              ? "#e5e7eb"
              : variant === "failed"
                ? "#fee2e2"
                : "#f3f4f6",
    borderRadius: "999px",
    color:
      variant === "active"
        ? "#166534"
        : variant === "paused"
          ? "#92400e"
          : variant === "cancelled"
            ? "#4b5563"
            : variant === "expired"
              ? "#374151"
              : variant === "failed"
                ? "#991b1b"
                : "#4b5563",
    display: "inline-block",
    fontSize: "0.85rem",
    fontWeight: 700,
    padding: "4px 10px",
  }) as const;

export const terminalCardStyle = {
  background: "#f9fafb",
} as const;

export const recoverySectionSummaryStyle = {
  color: "#374151",
  margin: 0,
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryBoardGridStyle = {
  display: "grid",
  gap: "0.75rem",
  gridTemplateColumns: "repeat(auto-fit, minmax(9.5rem, 1fr))",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryBoardStatStyle = {
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
  borderRadius: "12px",
  minWidth: 0,
  padding: "0.75rem 0.85rem",
} as const;

export const recoveryBoardStatLabelStyle = {
  color: "#4b5563",
  fontSize: "0.85rem",
  margin: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryBoardStatValueStyle = {
  color: "#111827",
  fontSize: "1.05rem",
  fontWeight: 700,
  margin: "0.2rem 0 0",
  overflowWrap: "anywhere",
} as const;

export const recoveryBoardSearchStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: "0.5rem",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryBoardSearchInputStyle = {
  boxSizing: "border-box",
  flex: "1 1 12rem",
  font: "inherit",
  maxWidth: "100%",
  minWidth: 0,
  padding: "0.55rem 0.7rem",
} as const;

export const recoveryBoardPagerStyle = {
  alignItems: "center",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.5rem",
  justifyContent: "space-between",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryCardStyle = {
  boxSizing: "border-box",
  maxWidth: "100%",
  minWidth: 0,
  width: "100%",
} as const;

export const recoveryCardBodyStyle = {
  display: "flex",
  flexDirection: "column",
  gap: "0.75rem",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryCardHeaderStyle = {
  alignItems: "flex-start",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.75rem",
  justifyContent: "space-between",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryCustomerNameStyle = {
  color: "#111827",
  fontSize: "1.05rem",
  fontWeight: 700,
  margin: 0,
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryAmountStyle = {
  color: "#111827",
  flexShrink: 0,
  fontSize: "1.05rem",
  fontWeight: 700,
  margin: 0,
  marginLeft: "auto",
  maxWidth: "100%",
  textAlign: "right",
  whiteSpace: "nowrap",
} as const;

export const recoveryCustomerBlockStyle = {
  flex: "1 1 12rem",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryReasonStyle = {
  color: "#4b5563",
  margin: "0.2rem 0 0",
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryMetaRowStyle = {
  alignItems: "center",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.65rem",
  justifyContent: "space-between",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryAttemptTrackStyle = {
  display: "grid",
  gap: "0.35rem",
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
  marginTop: "0.15rem",
  maxWidth: "100%",
  minWidth: 0,
  width: "100%",
} as const;

export const recoveryAttemptSegmentStyle = (
  filled: boolean,
  tone: "warning" | "danger" = "warning",
) =>
  ({
    background: filled ? (tone === "danger" ? "#dc2626" : "#d97706") : "#e5e7eb",
    borderRadius: "999px",
    height: "8px",
    minWidth: 0,
  }) as const;

export const recoveryDividerStyle = {
  border: 0,
  borderTop: "1px solid #e5e7eb",
  margin: "0.15rem 0",
} as const;

export const recoveryCheckTitleStyle = {
  alignItems: "center",
  color: "#111827",
  display: "flex",
  flexWrap: "wrap",
  fontWeight: 700,
  gap: "0.4rem",
  margin: 0,
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryMutedStyle = {
  color: "#4b5563",
  margin: 0,
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryTextStyle = {
  margin: 0,
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
} as const;

export const recoveryDetailsStyle = {
  color: "#4b5563",
  fontSize: "0.92rem",
  maxWidth: "100%",
  minWidth: 0,
} as const;

export const recoveryDetailsSummaryStyle = {
  cursor: "pointer",
  fontWeight: 600,
} as const;

export const recoveryBadgeStyle = (
  tone: "warning" | "success" | "danger" | "neutral",
) =>
  ({
    ...statusBadgeStyle(
      tone === "success"
        ? "active"
        : tone === "danger"
          ? "failed"
          : tone === "warning"
            ? "paused"
            : "other",
    ),
    maxWidth: "100%",
    overflowWrap: "anywhere",
    whiteSpace: "normal",
  }) as const;
