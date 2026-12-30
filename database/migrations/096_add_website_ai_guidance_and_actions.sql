CREATE TABLE public.website_ai_support_guidance (
    question_id UUID PRIMARY KEY,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    approved_by BIGINT REFERENCES public.employees(employee_id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    searchable TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('english'::regconfig, question)
    ) STORED
);

CREATE INDEX website_ai_support_guidance_search_idx
    ON public.website_ai_support_guidance USING gin (searchable);

CREATE TABLE public.website_message_staff_actions (
    request_id UUID PRIMARY KEY,
    message_id BIGINT NOT NULL REFERENCES public.website_contact_messages(message_id) ON DELETE CASCADE,
    customer_id INTEGER REFERENCES public.customers(customer_id) ON DELETE SET NULL,
    employee_id BIGINT REFERENCES public.employees(employee_id) ON DELETE SET NULL,
    tool TEXT NOT NULL CHECK (tool IN ('update_customer_email', 'create_service_ticket')),
    summary TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX website_message_staff_actions_message_idx
    ON public.website_message_staff_actions (message_id, created_at);
