-- Optional local seed. Safe to run repeatedly.
-- Creates nothing user-owned; profiles are provisioned by the auth trigger.
select 'ai-clipper schema present' as status,
       (select count(*) from information_schema.tables
        where table_schema='public' and table_name like 'ac\_%') as ac_tables;
