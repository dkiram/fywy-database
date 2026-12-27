CREATE TABLE public.website_message_replies (
    request_id TEXT PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    message_id BIGINT NOT NULL REFERENCES public.website_contact_messages(message_id),
    employee_id BIGINT REFERENCES public.employees(employee_id) ON DELETE SET NULL,
    recipient_email TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    provider_message_id TEXT,
    sent_at TIMESTAMPTZ
);
