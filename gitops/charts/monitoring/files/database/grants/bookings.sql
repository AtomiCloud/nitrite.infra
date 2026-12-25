-- exactly the columns the queries of bookings.yaml name; nothing that names a person (no UserId, Passenger_*, passport)
GRANT SELECT ("Status","Date","Direction","CreatedAt","CompletedAt","TicketCompletedAt","LastBuyingAt","FirstRecoveringAt",
  "Priority","CancelSource","SubmissionId","PartyId","PayStartedAt","FenceResolvedAt","BookingNo","Ticket") ON "Bookings" TO :"role";
GRANT SELECT ("CreatedAt","ConfirmedAt") ON "BookingCancellations" TO :"role";
GRANT SELECT ("Id","Status") ON "PayNowOrders" TO :"role";
GRANT SELECT ("Id","DecisionReason") ON "GuaranteedGroups" TO :"role";
