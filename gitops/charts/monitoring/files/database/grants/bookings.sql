-- exactly the columns the queries of bookings.yaml name; nothing that names a person (no UserId, Passenger_*, passport)
GRANT SELECT ("Status","Date","Direction","CreatedAt","TicketCompletedAt","LastBuyingAt","FirstRecoveringAt",
  "Priority","CancelSource","SubmissionId","PartyId","PayStartedAt","FenceResolvedAt","BookingNo") ON "Bookings" TO :"role";
GRANT SELECT ("CreatedAt","ConfirmedAt") ON "BookingCancellations" TO :"role";
GRANT SELECT ("Id","Status") ON "PayNowOrders" TO :"role";
GRANT SELECT ("Id","DecisionReason") ON "GuaranteedGroups" TO :"role";

-- Tickets without their file. When an account is erased zinc removes its files on purpose: those are not missing. For that
-- the question must see whose booking it is, and the reader may not. So it runs with the rights of the database's owner
-- (SECURITY DEFINER), takes nothing in and gives ONE number out. A booking without a row in "Users" counts as missing.
-- The body is a string on purpose (no BEGIN ATOMIC, no view): nothing of zinc depends on it, a migration is never held up.
-- A column that is gone makes the query fail, and alarm 9 tells us.
CREATE OR REPLACE FUNCTION public.monitoring_ticket_file_missing() RETURNS bigint
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) FROM public."Bookings" b LEFT JOIN public."Users" u ON u."Id" = b."UserId"
  WHERE b."Ticket" IS NULL AND b."Status" IN (2,10)
    AND COALESCE(b."TicketCompletedAt", b."CompletedAt") < now() - interval '60 minutes'
    AND b."Date" >= (now() AT TIME ZONE 'Asia/Singapore')::date
    AND u."WipedAt" IS NULL
$$;
REVOKE ALL ON FUNCTION public.monitoring_ticket_file_missing() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.monitoring_ticket_file_missing() TO :"role";
