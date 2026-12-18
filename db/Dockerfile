# Postgres + schema/seed đóng gói trong image: server prod không cần có file SQL trên đĩa,
# và schema đi cùng version với code (cùng tag).
FROM postgres:16-alpine
COPY init/ /docker-entrypoint-initdb.d/
