GRANT SELECT ("Id","State","Amount","CaptureAmount","ActAt","LastReadAt","HeldAt","EndingAt","CreatedAt","UpdatedAt","CapturedAt",
  "FallbackState","FallbackSince","FallbackReleaseIntent","ReleasePending","FeeCapturedSgd","FeeRefundState","FeeRefundSince") ON "CardHolds" TO :"role";
GRANT SELECT ("HoldId","CapturedAmount","State","UpdatedAt") ON "CardCharges" TO :"role";
GRANT SELECT ("Status","Amount") ON "CardRefunds" TO :"role";
GRANT SELECT ("State","CapturedAmount","AttemptId") ON "GuaranteeFeeCharges" TO :"role";
GRANT SELECT ("SettledAt") ON "HoldForeignRefunds" TO :"role";
GRANT SELECT ("State","Scope","ResolvedAt") ON "PaymentRecoveries" TO :"role";
