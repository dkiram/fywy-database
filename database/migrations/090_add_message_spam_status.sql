ALTER TABLE public.website_contact_messages
    DROP CONSTRAINT website_contact_messages_status_check,
    ADD CONSTRAINT website_contact_messages_status_check
        CHECK (status IN ('new', 'replied', 'follow_up', 'done', 'spam'));
