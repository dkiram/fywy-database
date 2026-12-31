ALTER TABLE public.website_message_ai
    ADD COLUMN routing_complete BOOLEAN NOT NULL DEFAULT false;

-- Keep the owner of a case already routed to Inkling or already handled by Qwen.
UPDATE public.website_message_ai
SET routing_complete = true,
    lookup_tools = CASE WHEN worker_lane = 'service' AND NOT ('service_issues' = ANY(lookup_tools))
                        THEN array_append(lookup_tools, 'service_issues') ELSE lookup_tools END
WHERE worker_lane = 'service' OR state->>'status' IN ('question', 'draft');
