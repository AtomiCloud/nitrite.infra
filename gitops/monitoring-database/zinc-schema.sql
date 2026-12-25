-- zinc's real schema for the tables the monitoring queries touch, plus decoy tables with personal data (the tests prove
-- the read-only user cannot read those). Made with pg_dump --schema-only from the output of zinc's own migrations
-- (nitrite.zinc v1.121.1, `dotnet ef migrations script --idempotent`, applied by its owner on PostgreSQL 17).
-- Foreign keys and triggers are left out (not needed for reads). Tables of other kinds are left out. Made-up data only: see monitoring-database.test.ts.
-- Regenerate after a zinc release that changes one of these tables, then run the test.
--
-- PostgreSQL database dump
--


-- Dumped from database version 17.12
-- Dumped by pg_dump version 17.12

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: BookingCancellations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."BookingCancellations" (
    "Id" uuid NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "ConfirmedAt" timestamp with time zone,
    "LastPublishedAt" timestamp with time zone,
    "Publishes" integer NOT NULL,
    "NextPublishAt" timestamp with time zone
);


--
-- Name: Bookings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Bookings" (
    "Id" uuid NOT NULL,
    "CreatedAt" timestamp with time zone DEFAULT now() NOT NULL,
    "Status" smallint DEFAULT 0 NOT NULL,
    "CompletedAt" timestamp with time zone,
    "Date" date NOT NULL,
    "Time" time without time zone NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Direction" integer DEFAULT 0 NOT NULL,
    "Ticket" character varying(128),
    "Passenger_FullName" character varying(512) DEFAULT ''::text NOT NULL,
    "Passenger_Gender" smallint DEFAULT 0 NOT NULL,
    "Passenger_PassportExpiry" date DEFAULT '-infinity'::date NOT NULL,
    "Passenger_PassportNumber" character varying(64) DEFAULT ''::text NOT NULL,
    "TransactionId" uuid DEFAULT '00000000-0000-0000-0000-000000000000'::uuid NOT NULL,
    "BookingNo" character varying(128),
    "TicketNo" character varying(128),
    "LastBuyingAt" timestamp with time zone,
    "Priority" boolean DEFAULT false NOT NULL,
    "PriorityFee" numeric(16,8),
    "RecoveryRetries" integer DEFAULT 0 NOT NULL,
    "PriceBreakdown" jsonb,
    "PrioritizedAt" timestamp with time zone,
    "PrioritizedBy" character varying(128),
    "KtmbAmount" numeric(16,8),
    "KtmbCurrency" character varying(8),
    "KtmbRefundAmount" numeric(16,8),
    "KtmbRefundCurrency" character varying(8),
    "FirstRecoveringAt" timestamp with time zone,
    "PaymentMethod" smallint DEFAULT 0 NOT NULL,
    "SubmissionId" uuid,
    "PayNowShare" numeric(16,8),
    "BuyAttemptId" uuid,
    "FenceResolvedAt" timestamp with time zone,
    "LastSlotTime" time without time zone,
    "PartyId" uuid,
    "PassportKey" bytea,
    "PassportKeyId" bytea,
    "PayStartedAt" timestamp with time zone,
    "PayToken" uuid,
    "SlotOptions" time without time zone[],
    "TicketCompletedAt" timestamp with time zone,
    "CancelSource" smallint,
    "GuaranteeLeftAt" timestamp with time zone,
    "GuaranteeLeftGroupId" uuid
);


--
-- Name: COLUMN "Bookings"."RecoveryRetries"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public."Bookings"."RecoveryRetries" IS 'Times this booking was recycled from Recovering back to Pending (RecoverRevert); capped by Recovery:MaxRetries';


--
-- Name: COLUMN "Bookings"."FirstRecoveringAt"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public."Bookings"."FirstRecoveringAt" IS 'When the booking first entered Recovering (first duplicate-passport rejection); start of the Recovery:MaxWindowMinutes retry window';


--
-- Name: CardCharges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."CardCharges" (
    "Id" uuid NOT NULL,
    "BookingId" uuid NOT NULL,
    "SavedCardId" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "IntentId" character varying(128),
    "State" smallint NOT NULL,
    "DeclineCode" character varying(128),
    "DeclineMessage" character varying(512),
    "CapturedAmount" numeric(16,8) NOT NULL,
    "DeclineEmailSentAt" timestamp with time zone,
    "NextAttemptAt" timestamp with time zone,
    "ReconcileAttempts" integer NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "ReleasePending" boolean DEFAULT false NOT NULL,
    "CaptureFailedAt" timestamp with time zone,
    "RecoveryAttemptId" uuid,
    "RecoveryMoneyTerminalAt" timestamp with time zone,
    "RecoveryPending" boolean DEFAULT false NOT NULL,
    "RecoveryRefundBasisPending" boolean DEFAULT false NOT NULL,
    "RefundDispatchRevision" bigint DEFAULT 0 NOT NULL,
    "CapturedAt" timestamp with time zone,
    "HoldId" uuid,
    "OwedAmount" numeric(16,8)
);


--
-- Name: CardRefunds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."CardRefunds" (
    "Id" uuid NOT NULL,
    "CardChargeId" uuid NOT NULL,
    "BookingId" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "Status" smallint NOT NULL,
    "AirwallexRefundId" character varying(128),
    "Arn" character varying(64),
    "FailureReason" character varying(128),
    "EmailSentAt" timestamp with time zone,
    "NextAttemptAt" timestamp with time zone,
    "Attempts" integer NOT NULL,
    "RequestedAmount" numeric(16,8),
    "KtmbAttemptId" character varying(64),
    "KtmbConfirmedAt" timestamp with time zone,
    "Generation" integer NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "StuckAlertedAt" timestamp with time zone,
    "WaitingSince" timestamp with time zone,
    "RecoveryLateCapture" boolean DEFAULT false NOT NULL,
    "RecoveryPrincipalRefund" boolean DEFAULT false NOT NULL,
    "DispatchToken" uuid,
    "DispatchGeneration" integer,
    "DispatchIntentId" character varying(128),
    "DispatchAmount" numeric(16,8),
    "DispatchStartedAt" timestamp with time zone,
    "DispatchFinalPaid" boolean DEFAULT false NOT NULL,
    "KnownDispatchHistoryJson" jsonb,
    "InitialDispatchHistoryRecorded" boolean DEFAULT false NOT NULL,
    CONSTRAINT "CK_CardRefunds_RecoveryKind" CHECK ((NOT ("RecoveryLateCapture" AND "RecoveryPrincipalRefund")))
);


--
-- Name: PaymentRecoveries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."PaymentRecoveries" (
    "Id" uuid NOT NULL,
    "BookingId" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Generation" uuid NOT NULL,
    "State" smallint NOT NULL,
    "Scope" smallint NOT NULL,
    "StaffReason" smallint,
    "AmountDue" numeric(12,2) NOT NULL,
    "Currency" text NOT NULL,
    "FirstFailureAt" timestamp with time zone NOT NULL,
    "DueAt" timestamp with time zone NOT NULL,
    "DepartureAt" timestamp with time zone NOT NULL,
    "FailedChargeId" uuid NOT NULL,
    "SafeReasonCode" character varying(64) NOT NULL,
    "RetryUsedAt" timestamp with time zone,
    "RetryCardId" uuid,
    "Version" integer NOT NULL,
    "DispatchClosedAt" timestamp with time zone,
    "CancelRequestedAt" timestamp with time zone,
    "CancelAttemptId" text,
    "ResolvedAt" timestamp with time zone,
    "Resolution" smallint,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "ResolvedBy" text,
    "ResolutionEvidence" character varying(1000),
    "CreatedAt" timestamp with time zone NOT NULL,
    "NextCheckAt" timestamp with time zone,
    "PaidAmount" numeric(12,2),
    "PaidChargeId" uuid
);


--
-- Name: Transactions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Transactions" (
    "Id" uuid NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "Name" character varying(256) NOT NULL,
    "Description" character varying(8192) NOT NULL,
    "TransactionType" smallint NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "From" character varying(128) NOT NULL,
    "To" character varying(128) NOT NULL,
    "WalletId" uuid NOT NULL,
    "PaymentId" uuid
);


--
-- Name: CardHolds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."CardHolds" (
    "Id" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "SubmissionId" uuid NOT NULL,
    "GroupId" uuid,
    "Date" date NOT NULL,
    "Direction" smallint NOT NULL,
    "Kind" character varying(16) NOT NULL,
    "SavedCardId" uuid NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "FeeSgd" numeric(16,8) NOT NULL,
    "Long" boolean NOT NULL,
    "State" character varying(16) NOT NULL,
    "HeldAt" timestamp with time zone,
    "ActAt" timestamp with time zone,
    "IntentId" character varying(128),
    "CaptureAmount" numeric(16,8) NOT NULL,
    "EndReason" character varying(32),
    "NextAttemptAt" timestamp with time zone,
    "Attempts" integer NOT NULL,
    "CaptureKey" integer NOT NULL,
    "CaptureSentAt" timestamp with time zone,
    "CapturedAt" timestamp with time zone,
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "ChargeDay" integer DEFAULT 0 NOT NULL,
    "LastReadAt" timestamp with time zone,
    "FallbackIntentId" character varying(128),
    "FallbackSentAt" timestamp with time zone,
    "FallbackState" character varying(16),
    "CaptureClaimUntil" timestamp with time zone,
    "EndingAt" timestamp with time zone,
    "ReleasePending" boolean DEFAULT false NOT NULL,
    "FallbackAlertedAt" timestamp with time zone,
    "FallbackClaimUntil" timestamp with time zone,
    "FallbackKey" integer DEFAULT 0 NOT NULL,
    "FallbackReleaseIntent" character varying(128),
    "FallbackSince" timestamp with time zone,
    "FeeCapturedSgd" numeric(16,8) DEFAULT 0.0 NOT NULL,
    "FeeRefundState" character varying(16),
    "FeeRefundSentAt" timestamp with time zone,
    "FeeRefundSince" timestamp with time zone,
    "GoneSeenAt" timestamp with time zone,
    CONSTRAINT "CK_CardHolds_Capture" CHECK ((("CaptureAmount" >= (0)::numeric) AND ("CaptureAmount" <= "Amount")))
);


--
-- Name: PayNowRefunds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."PayNowRefunds" (
    "Id" uuid NOT NULL,
    "BookingId" uuid,
    "OrderId" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "Reason" smallint NOT NULL,
    "Status" smallint NOT NULL,
    "PayeeLegalName" character varying(140) NOT NULL,
    "PayeePhone" character varying(16) NOT NULL,
    "Generation" integer NOT NULL,
    "TransferId" character varying(128),
    "FailureReason" character varying(256),
    "Attempts" integer NOT NULL,
    "EmailSentAt" timestamp with time zone,
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "EmailClaimUntil" timestamp with time zone,
    "ManualReference" character varying(128),
    "NextAttemptAt" timestamp with time zone,
    "PayableAt" timestamp with time zone,
    "SendingSince" timestamp with time zone,
    "SendingUntil" timestamp with time zone,
    "SettledAt" timestamp with time zone,
    "Version" integer DEFAULT 0 NOT NULL,
    "GuaranteedGroupId" uuid,
    CONSTRAINT "CK_PayNowRefunds_Target" CHECK ((("BookingId" IS NOT NULL) <> ("GuaranteedGroupId" IS NOT NULL)))
);


--
-- Name: GuaranteeFeeCharges; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."GuaranteeFeeCharges" (
    "Id" uuid NOT NULL,
    "GuaranteedGroupId" uuid NOT NULL,
    "SavedCardId" uuid NOT NULL,
    "AttemptId" uuid NOT NULL,
    "State" character varying(24) NOT NULL,
    "Attempts" integer NOT NULL,
    "ReconciliationAttempts" integer NOT NULL,
    "NextAttemptAt" timestamp with time zone,
    "IntentId" character varying(128),
    "Amount" numeric(16,8) NOT NULL,
    "CapturedAmount" numeric(16,8) NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL
);


--
-- Name: GuaranteeSettings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."GuaranteeSettings" (
    "Id" integer NOT NULL,
    "ModeOverride" smallint,
    "UpdatedAt" timestamp with time zone,
    "UpdatedBy" character varying(128),
    "StopReason" character varying(512),
    "Stopped" boolean DEFAULT false NOT NULL,
    "StoppedAt" timestamp with time zone,
    "StoppedBy" character varying(128),
    "PriceFreeBelowSgd" numeric(16,8),
    "PriceMarginPercent" numeric(16,8),
    "PriceMinFeeSgd" numeric(16,8),
    "PriceRevision" integer DEFAULT 0 NOT NULL,
    "PriceUpdatedAt" timestamp with time zone,
    "PriceUpdatedBy" character varying(128),
    "LossLimitSgd" numeric(16,8) DEFAULT 0.0 NOT NULL,
    "SplitTrains" smallint DEFAULT 0 NOT NULL,
    "HoldGuaranteed" boolean DEFAULT false NOT NULL,
    "HoldOrdinary" boolean DEFAULT false NOT NULL,
    "HoldSingle" boolean DEFAULT false NOT NULL,
    "HoldLongBrands" character varying(128) DEFAULT 'mastercard'::character varying NOT NULL,
    "HoldLongDay" integer DEFAULT 25 NOT NULL,
    "HoldNormalDay" integer DEFAULT 4 NOT NULL,
    CONSTRAINT "CK_GuaranteeSettings_Singleton" CHECK (("Id" = 1))
);


--
-- Name: GuaranteedGroups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."GuaranteedGroups" (
    "Id" uuid NOT NULL,
    "QuoteId" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Status" character varying(16) NOT NULL,
    "Mode" smallint NOT NULL,
    "PaymentMethod" smallint NOT NULL,
    "Direction" integer NOT NULL,
    "Date" date NOT NULL,
    "Time" time without time zone NOT NULL,
    "People" integer NOT NULL,
    "FeeSgd" numeric(16,8) NOT NULL,
    "WouldFeeSgd" numeric(16,8),
    "ChanceAll" double precision NOT NULL,
    "ChancePartial" double precision NOT NULL,
    "PerPerson" double precision[] NOT NULL,
    "ExpectedCostSgd" numeric(16,8) NOT NULL,
    "ReserveSgd" numeric(16,8) NOT NULL,
    "ModelVersion" character varying(128) NOT NULL,
    "RulesVersion" character varying(128) NOT NULL,
    "Snapshot" text,
    "QuotedAt" timestamp with time zone NOT NULL,
    "CutStartAt" timestamp with time zone NOT NULL,
    "CutFloorAt" timestamp with time zone NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "DecidedAt" timestamp with time zone,
    "DecisionReason" character varying(64),
    "NotifiedAt" timestamp with time zone,
    "NotificationClaimUntil" timestamp with time zone,
    "LastCheckedAt" timestamp with time zone,
    "LedgerCheckedAt" timestamp with time zone,
    "ClosedAt" timestamp with time zone,
    "Estimated" boolean NOT NULL,
    "FeeKeptSgd" numeric(16,8) NOT NULL,
    "FeeLostSgd" numeric(16,8) NOT NULL,
    "HandBackCostSgd" numeric(16,8) NOT NULL,
    "RefundCostSgd" numeric(16,8) NOT NULL,
    "PnlSgd" numeric(16,8) NOT NULL,
    "RefundedSgd" numeric(16,8),
    "DoubleBoughtAt" timestamp with time zone,
    "CutFloors" timestamp with time zone[],
    "CutStarts" timestamp with time zone[],
    "Times" time without time zone[],
    "SplitTrains" boolean DEFAULT false NOT NULL
);


--
-- Name: HoldForeignRefunds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."HoldForeignRefunds" (
    "ProviderRefundId" character varying(128) NOT NULL,
    "IntentId" character varying(128) NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "FirstSeenAt" timestamp with time zone NOT NULL,
    "SettledAt" timestamp with time zone,
    "SettledBy" character varying(128),
    "BookingId" uuid,
    "Reason" character varying(512)
);


--
-- Name: Passengers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Passengers" (
    "Id" uuid NOT NULL,
    "FullName" character varying(512) NOT NULL,
    "Gender" smallint NOT NULL,
    "PassportExpiry" date NOT NULL,
    "PassportNumber" character varying(64) NOT NULL,
    "UserId" character varying(128) NOT NULL
);


--
-- Name: PayNowOrders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."PayNowOrders" (
    "Id" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "Currency" character varying(3) NOT NULL,
    "Status" smallint NOT NULL,
    "IntentId" character varying(128),
    "ClientSecret" character varying(1024),
    "QrCode" character varying(1024),
    "QrPageUrl" character varying(1024),
    "ExpiresAt" timestamp with time zone NOT NULL,
    "PaidAt" timestamp with time zone,
    "PaidAmount" numeric(16,8),
    "PayeeLegalName" character varying(140) NOT NULL,
    "PayeePhone" character varying(16) NOT NULL,
    "ReceiptEmailSentAt" timestamp with time zone,
    "ReceiptClaimUntil" timestamp with time zone,
    "LastCheckedAt" timestamp with time zone,
    "OrphanIntentId" character varying(128),
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL
);


--
-- Name: Payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Payments" (
    "Id" uuid NOT NULL,
    "ExternalReference" character varying(256) NOT NULL,
    "Gateway" character varying(32) NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "CapturedAmount" numeric(16,8) NOT NULL,
    "Currency" character varying(16) NOT NULL,
    "LastUpdated" timestamp with time zone NOT NULL,
    "Status" character varying(32) NOT NULL,
    "Statuses" jsonb NOT NULL,
    "AdditionalData" jsonb NOT NULL,
    "WalletId" uuid NOT NULL
);


--
-- Name: SavedCards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SavedCards" (
    "Id" uuid NOT NULL,
    "UserId" character varying(128) NOT NULL,
    "Status" smallint NOT NULL,
    "ConsentId" character varying(128),
    "PaymentMethodId" character varying(128),
    "Brand" character varying(32),
    "Last4" character varying(4),
    "ExpMonth" integer,
    "ExpYear" integer,
    "ThreeDsResult" character varying(64),
    "InvalidReason" character varying(256),
    "InvalidAt" timestamp with time zone,
    "Reactivations" integer NOT NULL,
    "SetupRef" character varying(64),
    "CreatedAt" timestamp with time zone NOT NULL,
    "UpdatedAt" timestamp with time zone NOT NULL,
    "IntentId" character varying(128)
);


--
-- Name: Users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Users" (
    "Id" character varying(128) NOT NULL,
    "Username" character varying(256) NOT NULL,
    "Email" character varying(256),
    "EmailVerified" boolean,
    "Roles" text[],
    "ExtraRoles" text[] DEFAULT '{}'::text[] NOT NULL,
    "WipedAt" timestamp with time zone,
    "WipedById" character varying(128),
    "EmailNotifications" boolean DEFAULT true NOT NULL,
    "MarketingConsent" boolean DEFAULT false NOT NULL,
    "MarketingConsentAt" timestamp with time zone,
    "EmailSnapshotAt" timestamp with time zone
);


--
-- Name: Wallets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Wallets" (
    "Id" uuid NOT NULL,
    "Usable" numeric(16,8) NOT NULL,
    "WithdrawReserve" numeric(16,8) NOT NULL,
    "BookingReserve" numeric(16,8) NOT NULL,
    "UserId" character varying(128) NOT NULL
);


--
-- Name: Withdrawals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Withdrawals" (
    "Id" uuid NOT NULL,
    "CreatedAt" timestamp with time zone NOT NULL,
    "Status" smallint NOT NULL,
    "Amount" numeric(16,8) NOT NULL,
    "PayNowNumber" character varying(64) NOT NULL,
    "CompletedAt" timestamp with time zone,
    "Note" character varying(4096),
    "Receipt" character varying(64),
    "CompleterId" character varying(128),
    "WalletId" uuid NOT NULL,
    "ConfirmationNumber" character varying(64),
    "Fee" numeric(16,8),
    "PayoutAttempt" integer DEFAULT 0 NOT NULL,
    "ReconcileAttempts" integer DEFAULT 0 NOT NULL,
    "Method" smallint DEFAULT 0 NOT NULL
);


--
-- Name: COLUMN "Withdrawals"."Method"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public."Withdrawals"."Method" IS 'Payout rail: 0 = PayNow transfer, 1 = card refunds (Airwallex)';


--
-- Name: BookingCancellations PK_BookingCancellations; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."BookingCancellations"
    ADD CONSTRAINT "PK_BookingCancellations" PRIMARY KEY ("Id");


--
-- Name: Bookings PK_Bookings; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Bookings"
    ADD CONSTRAINT "PK_Bookings" PRIMARY KEY ("Id");


--
-- Name: CardCharges PK_CardCharges; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CardCharges"
    ADD CONSTRAINT "PK_CardCharges" PRIMARY KEY ("Id");


--
-- Name: CardHolds PK_CardHolds; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CardHolds"
    ADD CONSTRAINT "PK_CardHolds" PRIMARY KEY ("Id");


--
-- Name: CardRefunds PK_CardRefunds; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."CardRefunds"
    ADD CONSTRAINT "PK_CardRefunds" PRIMARY KEY ("Id");


--
-- Name: GuaranteeFeeCharges PK_GuaranteeFeeCharges; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."GuaranteeFeeCharges"
    ADD CONSTRAINT "PK_GuaranteeFeeCharges" PRIMARY KEY ("Id");


--
-- Name: GuaranteeSettings PK_GuaranteeSettings; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."GuaranteeSettings"
    ADD CONSTRAINT "PK_GuaranteeSettings" PRIMARY KEY ("Id");


--
-- Name: GuaranteedGroups PK_GuaranteedGroups; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."GuaranteedGroups"
    ADD CONSTRAINT "PK_GuaranteedGroups" PRIMARY KEY ("Id");


--
-- Name: HoldForeignRefunds PK_HoldForeignRefunds; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."HoldForeignRefunds"
    ADD CONSTRAINT "PK_HoldForeignRefunds" PRIMARY KEY ("ProviderRefundId");


--
-- Name: Passengers PK_Passengers; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Passengers"
    ADD CONSTRAINT "PK_Passengers" PRIMARY KEY ("Id");


--
-- Name: PayNowOrders PK_PayNowOrders; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."PayNowOrders"
    ADD CONSTRAINT "PK_PayNowOrders" PRIMARY KEY ("Id");


--
-- Name: PayNowRefunds PK_PayNowRefunds; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."PayNowRefunds"
    ADD CONSTRAINT "PK_PayNowRefunds" PRIMARY KEY ("Id");


--
-- Name: PaymentRecoveries PK_PaymentRecoveries; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."PaymentRecoveries"
    ADD CONSTRAINT "PK_PaymentRecoveries" PRIMARY KEY ("Id");


--
-- Name: Payments PK_Payments; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Payments"
    ADD CONSTRAINT "PK_Payments" PRIMARY KEY ("Id");


--
-- Name: SavedCards PK_SavedCards; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SavedCards"
    ADD CONSTRAINT "PK_SavedCards" PRIMARY KEY ("Id");


--
-- Name: Transactions PK_Transactions; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Transactions"
    ADD CONSTRAINT "PK_Transactions" PRIMARY KEY ("Id");


--
-- Name: Users PK_Users; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Users"
    ADD CONSTRAINT "PK_Users" PRIMARY KEY ("Id");


--
-- Name: Wallets PK_Wallets; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Wallets"
    ADD CONSTRAINT "PK_Wallets" PRIMARY KEY ("Id");


--
-- Name: Withdrawals PK_Withdrawals; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Withdrawals"
    ADD CONSTRAINT "PK_Withdrawals" PRIMARY KEY ("Id");


--
-- Name: IX_BookingCancellations_ConfirmedAt_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_BookingCancellations_ConfirmedAt_CreatedAt" ON public."BookingCancellations" USING btree ("ConfirmedAt", "CreatedAt");


--
-- Name: IX_Bookings_CompletedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_CompletedAt" ON public."Bookings" USING btree ("CompletedAt") WHERE ("CompletedAt" IS NOT NULL);


--
-- Name: IX_Bookings_CreatedAt_Id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_CreatedAt_Id" ON public."Bookings" USING btree ("CreatedAt" DESC, "Id");


--
-- Name: IX_Bookings_Date_Direction_PassportKey; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_Date_Direction_PassportKey" ON public."Bookings" USING btree ("Date", "Direction", "PassportKey");


--
-- Name: IX_Bookings_FulfilTime; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_FulfilTime" ON public."Bookings" USING btree ((("CompletedAt" IS NULL)), "CompletedAt" DESC, "Id");


--
-- Name: IX_Bookings_MissingTicket; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_MissingTicket" ON public."Bookings" USING btree ("Date" DESC, "Id") WHERE (("Ticket" IS NULL) AND ("Status" = ANY (ARRAY[2, 10])));


--
-- Name: IX_Bookings_PartyId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_PartyId" ON public."Bookings" USING btree ("PartyId");


--
-- Name: IX_Bookings_SlotOptions; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_SlotOptions" ON public."Bookings" USING gin ("SlotOptions");


--
-- Name: IX_Bookings_Status_Date_Id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_Status_Date_Id" ON public."Bookings" USING btree ("Status", "Date" DESC, "Id");


--
-- Name: IX_Bookings_SubmissionId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_SubmissionId" ON public."Bookings" USING btree ("SubmissionId");


--
-- Name: IX_Bookings_TransactionId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_TransactionId" ON public."Bookings" USING btree ("TransactionId");


--
-- Name: IX_Bookings_UnresolvedFence; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_UnresolvedFence" ON public."Bookings" USING btree ("PayStartedAt") WHERE (("PayStartedAt" IS NOT NULL) AND ("FenceResolvedAt" IS NULL));


--
-- Name: IX_Bookings_UserId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Bookings_UserId" ON public."Bookings" USING btree ("UserId");


--
-- Name: IX_CardCharges_BookingId_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_BookingId_CreatedAt" ON public."CardCharges" USING btree ("BookingId", "CreatedAt");


--
-- Name: IX_CardCharges_BookingId_Live; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardCharges_BookingId_Live" ON public."CardCharges" USING btree ("BookingId") WHERE ("State" = ANY (ARRAY[0, 1, 3, 5, 6, 9, 11]));


--
-- Name: IX_CardCharges_HoldCapturedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_HoldCapturedAt" ON public."CardCharges" USING btree ("CapturedAt") WHERE (("HoldId" IS NOT NULL) AND ("CapturedAt" IS NOT NULL));


--
-- Name: IX_CardCharges_HoldId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_HoldId" ON public."CardCharges" USING btree ("HoldId") WHERE ("HoldId" IS NOT NULL);


--
-- Name: IX_CardCharges_IntentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardCharges_IntentId" ON public."CardCharges" USING btree ("IntentId") WHERE ("HoldId" IS NULL);


--
-- Name: IX_CardCharges_RecoveryPending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_RecoveryPending" ON public."CardCharges" USING btree ("RecoveryPending") WHERE "RecoveryPending";


--
-- Name: IX_CardCharges_SavedCardId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_SavedCardId" ON public."CardCharges" USING btree ("SavedCardId");


--
-- Name: IX_CardCharges_State_NextAttemptAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_State_NextAttemptAt" ON public."CardCharges" USING btree ("State", "NextAttemptAt");


--
-- Name: IX_CardCharges_UserId_DeclineEmailSentAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardCharges_UserId_DeclineEmailSentAt" ON public."CardCharges" USING btree ("UserId", "DeclineEmailSentAt");


--
-- Name: IX_CardHolds_FallbackIntentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardHolds_FallbackIntentId" ON public."CardHolds" USING btree ("FallbackIntentId") WHERE ("FallbackIntentId" IS NOT NULL);


--
-- Name: IX_CardHolds_GroupId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_GroupId" ON public."CardHolds" USING btree ("GroupId") WHERE ("GroupId" IS NOT NULL);


--
-- Name: IX_CardHolds_IntentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardHolds_IntentId" ON public."CardHolds" USING btree ("IntentId") WHERE ("IntentId" IS NOT NULL);


--
-- Name: IX_CardHolds_Live; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardHolds_Live" ON public."CardHolds" USING btree ("SubmissionId", "Date", "Direction") WHERE (("State")::text = ANY ((ARRAY['placing'::character varying, 'held'::character varying, 'unclear'::character varying, 'ending'::character varying])::text[]));


--
-- Name: IX_CardHolds_ReleasePending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_ReleasePending" ON public."CardHolds" USING btree ("ReleasePending") WHERE "ReleasePending";


--
-- Name: IX_CardHolds_SavedCardId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_SavedCardId" ON public."CardHolds" USING btree ("SavedCardId");


--
-- Name: IX_CardHolds_State_ActAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_State_ActAt" ON public."CardHolds" USING btree ("State", "ActAt");


--
-- Name: IX_CardHolds_State_EndingAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_State_EndingAt" ON public."CardHolds" USING btree ("State", "EndingAt");


--
-- Name: IX_CardHolds_State_HeldAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_State_HeldAt" ON public."CardHolds" USING btree ("State", "HeldAt");


--
-- Name: IX_CardHolds_State_LastReadAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_State_LastReadAt" ON public."CardHolds" USING btree ("State", "LastReadAt");


--
-- Name: IX_CardHolds_UserId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardHolds_UserId" ON public."CardHolds" USING btree ("UserId");


--
-- Name: IX_CardRefunds_AirwallexRefundId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardRefunds_AirwallexRefundId" ON public."CardRefunds" USING btree ("AirwallexRefundId");


--
-- Name: IX_CardRefunds_BookingId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardRefunds_BookingId" ON public."CardRefunds" USING btree ("BookingId") WHERE ((NOT "RecoveryLateCapture") AND (NOT "RecoveryPrincipalRefund"));


--
-- Name: IX_CardRefunds_BookingId_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardRefunds_BookingId_CreatedAt" ON public."CardRefunds" USING btree ("BookingId", "CreatedAt");


--
-- Name: IX_CardRefunds_CardChargeId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardRefunds_CardChargeId" ON public."CardRefunds" USING btree ("CardChargeId") WHERE "RecoveryLateCapture";


--
-- Name: IX_CardRefunds_PrincipalCharge; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_CardRefunds_PrincipalCharge" ON public."CardRefunds" USING btree ("CardChargeId") WHERE "RecoveryPrincipalRefund";


--
-- Name: IX_CardRefunds_Status_UpdatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardRefunds_Status_UpdatedAt" ON public."CardRefunds" USING btree ("Status", "UpdatedAt");


--
-- Name: IX_CardRefunds_UserId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_CardRefunds_UserId" ON public."CardRefunds" USING btree ("UserId");


--
-- Name: IX_GuaranteeFeeCharges_GuaranteedGroupId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_GuaranteeFeeCharges_GuaranteedGroupId" ON public."GuaranteeFeeCharges" USING btree ("GuaranteedGroupId");


--
-- Name: IX_GuaranteeFeeCharges_State_NextAttemptAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_GuaranteeFeeCharges_State_NextAttemptAt" ON public."GuaranteeFeeCharges" USING btree ("State", "NextAttemptAt");


--
-- Name: IX_GuaranteedGroups_ClosedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_GuaranteedGroups_ClosedAt" ON public."GuaranteedGroups" USING btree ("ClosedAt");


--
-- Name: IX_GuaranteedGroups_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_GuaranteedGroups_CreatedAt" ON public."GuaranteedGroups" USING btree ("CreatedAt");


--
-- Name: IX_GuaranteedGroups_Direction_Date_Time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_GuaranteedGroups_Direction_Date_Time" ON public."GuaranteedGroups" USING btree ("Direction", "Date", "Time");


--
-- Name: IX_GuaranteedGroups_QuoteId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_GuaranteedGroups_QuoteId" ON public."GuaranteedGroups" USING btree ("QuoteId");


--
-- Name: IX_GuaranteedGroups_Status_CutStartAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_GuaranteedGroups_Status_CutStartAt" ON public."GuaranteedGroups" USING btree ("Status", "CutStartAt");


--
-- Name: IX_HoldForeignRefunds_IntentId_SettledAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_HoldForeignRefunds_IntentId_SettledAt" ON public."HoldForeignRefunds" USING btree ("IntentId", "SettledAt");


--
-- Name: IX_Passengers_UserId_PassportNumber; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_Passengers_UserId_PassportNumber" ON public."Passengers" USING btree ("UserId", "PassportNumber");


--
-- Name: IX_PayNowOrders_IntentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_PayNowOrders_IntentId" ON public."PayNowOrders" USING btree ("IntentId");


--
-- Name: IX_PayNowOrders_Status_ExpiresAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PayNowOrders_Status_ExpiresAt" ON public."PayNowOrders" USING btree ("Status", "ExpiresAt");


--
-- Name: IX_PayNowOrders_UserId_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PayNowOrders_UserId_CreatedAt" ON public."PayNowOrders" USING btree ("UserId", "CreatedAt");


--
-- Name: IX_PayNowRefunds_BookingId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_PayNowRefunds_BookingId" ON public."PayNowRefunds" USING btree ("BookingId");


--
-- Name: IX_PayNowRefunds_GuaranteedGroupId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_PayNowRefunds_GuaranteedGroupId" ON public."PayNowRefunds" USING btree ("GuaranteedGroupId") WHERE ("GuaranteedGroupId" IS NOT NULL);


--
-- Name: IX_PayNowRefunds_OrderId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PayNowRefunds_OrderId" ON public."PayNowRefunds" USING btree ("OrderId");


--
-- Name: IX_PayNowRefunds_Status_UpdatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PayNowRefunds_Status_UpdatedAt" ON public."PayNowRefunds" USING btree ("Status", "UpdatedAt");


--
-- Name: IX_PayNowRefunds_UserId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PayNowRefunds_UserId" ON public."PayNowRefunds" USING btree ("UserId");


--
-- Name: IX_PaymentRecoveries_BookingId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_PaymentRecoveries_BookingId" ON public."PaymentRecoveries" USING btree ("BookingId") WHERE ("ResolvedAt" IS NULL);


--
-- Name: IX_PaymentRecoveries_BookingId_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PaymentRecoveries_BookingId_CreatedAt" ON public."PaymentRecoveries" USING btree ("BookingId", "CreatedAt");


--
-- Name: IX_PaymentRecoveries_Generation; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_PaymentRecoveries_Generation" ON public."PaymentRecoveries" USING btree ("Generation");


--
-- Name: IX_PaymentRecoveries_NextCheckAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PaymentRecoveries_NextCheckAt" ON public."PaymentRecoveries" USING btree ("NextCheckAt");


--
-- Name: IX_PaymentRecoveries_State_DueAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_PaymentRecoveries_State_DueAt" ON public."PaymentRecoveries" USING btree ("State", "DueAt");


--
-- Name: IX_Payments_ExternalReference; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Payments_ExternalReference" ON public."Payments" USING btree ("ExternalReference");


--
-- Name: IX_Payments_WalletId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Payments_WalletId" ON public."Payments" USING btree ("WalletId");


--
-- Name: IX_SavedCards_ConsentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_SavedCards_ConsentId" ON public."SavedCards" USING btree ("ConsentId");


--
-- Name: IX_SavedCards_SetupRef; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_SavedCards_SetupRef" ON public."SavedCards" USING btree ("SetupRef");


--
-- Name: IX_SavedCards_UserId_CreatedAt; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_SavedCards_UserId_CreatedAt" ON public."SavedCards" USING btree ("UserId", "CreatedAt");


--
-- Name: IX_SavedCards_UserId_Current; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_SavedCards_UserId_Current" ON public."SavedCards" USING btree ("UserId") WHERE ("Status" = ANY (ARRAY[1, 2]));


--
-- Name: IX_SavedCards_UserId_Pending; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_SavedCards_UserId_Pending" ON public."SavedCards" USING btree ("UserId", "Status") WHERE ("Status" = 0);


--
-- Name: IX_Transactions_PaymentId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_Transactions_PaymentId" ON public."Transactions" USING btree ("PaymentId");


--
-- Name: IX_Transactions_WalletId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Transactions_WalletId" ON public."Transactions" USING btree ("WalletId");


--
-- Name: IX_Users_Username; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_Users_Username" ON public."Users" USING btree ("Username");


--
-- Name: IX_Wallets_UserId; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "IX_Wallets_UserId" ON public."Wallets" USING btree ("UserId");


--
-- Name: IX_Withdrawals_CompleterId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Withdrawals_CompleterId" ON public."Withdrawals" USING btree ("CompleterId");


--
-- Name: IX_Withdrawals_CreatedAt_Id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Withdrawals_CreatedAt_Id" ON public."Withdrawals" USING btree ("CreatedAt", "Id");


--
-- Name: IX_Withdrawals_WalletId; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IX_Withdrawals_WalletId" ON public."Withdrawals" USING btree ("WalletId");


--
-- Name: SavedCards payment_recovery_card_insert; Type: TRIGGER; Schema: public; Owner: -
--



--
-- Name: SavedCards payment_recovery_card_update; Type: TRIGGER; Schema: public; Owner: -
--



--
-- Name: Bookings FK_Bookings_BookingParties_PartyId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Bookings FK_Bookings_BookingSubmissions_SubmissionId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Bookings FK_Bookings_Transactions_TransactionId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Bookings FK_Bookings_Users_UserId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardCharges FK_CardCharges_Bookings_BookingId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardCharges FK_CardCharges_CardHolds_HoldId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardCharges FK_CardCharges_SavedCards_SavedCardId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardHolds FK_CardHolds_BookingSubmissions_SubmissionId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardHolds FK_CardHolds_GuaranteedGroups_GroupId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardHolds FK_CardHolds_SavedCards_SavedCardId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardHolds FK_CardHolds_Users_UserId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardRefunds FK_CardRefunds_Bookings_BookingId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: CardRefunds FK_CardRefunds_CardCharges_CardChargeId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: GuaranteeFeeCharges FK_GuaranteeFeeCharges_GuaranteedGroups_GuaranteedGroupId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: GuaranteedGroups FK_GuaranteedGroups_BookingSubmissions_Id; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: GuaranteedGroups FK_GuaranteedGroups_GuaranteeQuotes_QuoteId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Passengers FK_Passengers_Users_UserId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: PayNowOrders FK_PayNowOrders_BookingSubmissions_Id; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: PayNowRefunds FK_PayNowRefunds_Bookings_BookingId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: PayNowRefunds FK_PayNowRefunds_GuaranteedGroups_GuaranteedGroupId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: PayNowRefunds FK_PayNowRefunds_PayNowOrders_OrderId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: PaymentRecoveries FK_PaymentRecoveries_Bookings_BookingId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Payments FK_Payments_Wallets_WalletId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: SavedCards FK_SavedCards_Users_UserId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Transactions FK_Transactions_Payments_PaymentId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Transactions FK_Transactions_Wallets_WalletId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Wallets FK_Wallets_Users_UserId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Withdrawals FK_Withdrawals_Users_CompleterId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- Name: Withdrawals FK_Withdrawals_Wallets_WalletId; Type: FK CONSTRAINT; Schema: public; Owner: -
--



--
-- PostgreSQL database dump complete
--


