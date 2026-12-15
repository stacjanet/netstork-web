-- Uruchom na bazie Netstork i odeślij wynik (CSV/TXT). Pokazuje tylko strukturę, bez danych.
-- MS SQL Server (sqlcmd / SSMS):
SELECT t.TABLE_SCHEMA, t.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE
FROM INFORMATION_SCHEMA.TABLES t
JOIN INFORMATION_SCHEMA.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME, c.ORDINAL_POSITION;
-- To samo zapytanie działa też w PostgreSQL (psql).
