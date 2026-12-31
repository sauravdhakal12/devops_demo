# Problem
With apis, which are stateless they can be scaled up and down with ease. Since db is stateful, we only have a replica and always running on the same node, with label data=true. When we scale api up, connection to psql increases. With each api with connection pool size of 10, it will exhaust psql pretty quickly. With our api replica of 6 and psql connection limit of 25, testing with: `seq 1 40 | xargs -P 40 -I{} curl -s -o /dev/null -w "%{http_code}\n" "http://localhost:3000/scores?holdMs=500" | sort | uniq -c` to send 40 concurrent req fails heavily. I got 24 ok and 16 503.

# Solution
With PgBouncer as connection pooler, it sits between or app(apis) and PSQL and manages the connection pool. It establish a fix number of connection with psql, takes req from apis and multiplexes them over the same underlying fixed number of connections. So, no new connection with databse even if we scale up the apis. Apis always connect to pgBouncer. Here, all 40 req return 200.
