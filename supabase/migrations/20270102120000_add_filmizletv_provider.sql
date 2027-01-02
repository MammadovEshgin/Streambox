-- Add FilmizleTV (filmizletv.to) as provider tier 3, after HDFilm and Dizipal.
--
-- FilmizleTV is a Laravel catalogue that serves dual-audio HLS through
-- vidmixi-style "bePlayer" embeds, resolved wholly on device (see the tier-3
-- section of src/services/WebPlayerService.ts). The app's tier ORDER is
-- hardcoded in the resolver; this row only supplies the (rotatable) base URL —
-- so a domain move needs no OTA — and keeps the priority column consistent with
-- the resolve order. Idempotent: safe to re-run.

insert into public.provider_configs (id, label, base_url, referer, enabled, priority, notes, updated_at)
values (
  'filmizletv',
  'FilmizleTV',
  'https://filmizletv.to',
  'https://filmizletv.to/',
  true,
  2,
  'Tier-3 direct scraper — dual-audio HLS via vidmixi-style embeds (added 2027-01-02)',
  now()
)
on conflict (id) do update set
  label = excluded.label,
  base_url = excluded.base_url,
  referer = excluded.referer,
  enabled = excluded.enabled,
  priority = excluded.priority,
  notes = excluded.notes;

-- Keep the priority column reflecting the resolve order
-- (hdfilm=0, dizipal=1, filmizletv=2, dizibal=3, kultfilmler=4). The app ignores
-- this column (the tier order lives in code), so this is documentation only.
update public.provider_configs set priority = 3 where id = 'dizibal' and priority <> 3;
update public.provider_configs set priority = 4 where id = 'kultfilmler' and priority <> 4;
