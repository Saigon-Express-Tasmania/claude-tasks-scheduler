-- Optional sample data: a queue with three sequential prompts, saved as drafts.
-- Nothing runs until you start the queue in the dashboard.
--
-- Run it in the SQL editor after the owner account, one machine and one project
-- exist (docs/SUPABASE_SETUP.md). Each run adds the sample to your first project.
do $$
declare
  p public.projects;
  q uuid;
begin
  select * into p from public.projects where status = 'active' order by created_at limit 1;
  if not found then
    raise notice 'Create a project in the dashboard first. Nothing was added.';
    return;
  end if;
  insert into public.queues (owner_id, project_id, name, description, failure_policy)
  values (p.owner_id, p.id, 'Sample: small game in three steps', 'Three prompts that build on each other.', 'stop')
  returning id into q;
  insert into public.tasks (owner_id, project_id, queue_id, title, prompt, category, tags) values
  (p.owner_id, p.id, q, '1. Create the game skeleton',
   E'Work in {{project_path}}.\n\nCreate a minimal browser game skeleton in the folder `sample-game`: an `index.html`, a `game.js` with a fixed-timestep loop, and a canvas that scales to the window. Use no build step and no dependencies.\n\nFinish by listing the files you created and how to open the game.',
   'sample', '{sample}'),
  (p.owner_id, p.id, q, '2. Add player movement and scoring',
   E'Continue the game from the previous step.\n\nPrevious result:\n{{previous_task_result}}\n\nAdd keyboard and touch movement, falling objects to collect, a score, and a game-over state with restart. Keep game rules in functions that do not touch the DOM, so they can be tested.',
   'sample', '{sample}'),
  (p.owner_id, p.id, q, '3. Test and polish',
   E'Previous result:\n{{previous_task_result}}\n\nWrite tests for the game rules using the test runner built into Node.js, run them, and fix what they reveal. Then add a short `README.md` in `sample-game`, dated {{current_date}}.',
   'sample', '{sample}');
end $$;
