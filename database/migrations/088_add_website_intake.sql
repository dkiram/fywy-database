ALTER TABLE public.applications
    ADD COLUMN website_submission_id UUID UNIQUE,
    ADD COLUMN website_reference TEXT,
    ADD COLUMN website_notes TEXT,
    ADD COLUMN website_fee_jmd NUMERIC(14,2),
    ADD COLUMN website_fee_usd NUMERIC(14,2),
    ADD COLUMN website_reference_verified_at TIMESTAMPTZ;

CREATE INDEX applications_website_queue_idx
    ON public.applications (application_date DESC, application_id DESC)
    WHERE status = 'pending' AND website_submission_id IS NOT NULL;

CREATE INDEX applications_website_reference_idx
    ON public.applications (website_reference, application_id)
    WHERE status = 'pending' AND website_submission_id IS NOT NULL;

CREATE UNIQUE INDEX applications_verified_website_reference_idx
    ON public.applications (website_reference)
    WHERE website_reference_verified_at IS NOT NULL;

CREATE TABLE public.fygaro_payments (
    reference TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL UNIQUE,
    currency TEXT NOT NULL CHECK (currency IN ('JMD', 'USD')),
    amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE public.website_contact_messages (
    message_id BIGSERIAL PRIMARY KEY,
    submission_id UUID NOT NULL UNIQUE,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    email TEXT NOT NULL,
    telephone TEXT,
    message TEXT NOT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
