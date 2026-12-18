# SES production access: the request text (OWNER step)

Amazon SES starts in the **sandbox**: 200 emails a day, and only to addresses verified in
SES. Sign-up codes for real users need **production access**. Only the account owner can ask
for it, in the AWS console. Nothing here is sent automatically.

**When:** after `terraform/cluster/ses.tf` is applied and the domain shows DKIM `SUCCESS`
(RUNBOOK "Email (SES)" step 1). AWS reviews faster when the domain is already verified.

**Where:** AWS console, region **Asia Pacific (Singapore) ap-southeast-1** → Amazon SES →
Get set up (or Account dashboard) → **Request production access**.

Fill the form with:

| Field | Value |
|---|---|
| Mail type | **Transactional** |
| Website URL | `https://snatcherseal.com` |
| Additional contacts | your own email (AWS sends the answer there) |
| Preferred contact language | English |
| Acknowledgement | tick it (you agree to the AWS Acceptable Use Policy) |

**Use case description** (copy as is; change the numbers if you expect more):

```
SnatcherSeal (https://snatcherseal.com) is a service that books KTMB Shuttle Tebrau train
tickets between Johor Bahru and Singapore for its signed-up users.

We send email only from the verified domain snatcherseal.com (sender noreply@snatcherseal.com,
Easy DKIM, custom MAIL FROM mail.snatcherseal.com, SPF and DMARC published), from ap-southeast-1:

1. Account emails: a one-time verification code when a user signs up, adds an email
   address, signs in with an email code or resets a password. Sent only to the address the
   user just typed on our sign-in page, at their request.
2. Booking emails to our own signed-up users with a verified address: ticket issued,
   booking cancelled or refunded, payment card declined. Users can turn off non-essential
   booking emails in their account settings.

We do not buy, rent or import address lists. Every recipient signed up on our site and
verified the address with a code before we send anything else. Any future newsletter will
go only to users who opted in, with a one-click unsubscribe link.

Expected volume: about 100 to 300 emails a day at launch, below 1,000 a day in the first
months, with peaks when train tickets are released.

Bounces and complaints: the SES account-level suppression list is on for BOUNCE and
COMPLAINT, so we never send to an address that bounced or complained again. Hard-bouncing
addresses are not retried. Sign-up codes are only sent after a user action on our page,
which has rate limits.
```

After AWS approves: remove any `ses_sandbox_recipients` from your `terraform.tfvars` (they are
no longer needed) and apply. The daily quota AWS grants is shown on the SES Account dashboard.
