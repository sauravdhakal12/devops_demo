# Swarm

## Deploy
  - `docker swarm init` for initializing swarm
  - `docker node update --label-add data=true $(docker info --format '{{.SwarmNodeID}}')` {one time thing, add label to this node}
  - `docker stack deploy -c stack.yml app`
  - `docker stack services app` {to check all services in app swarm}
  - `docker stack ps app` {all containers: running, stopped, failed}
  - `docker service lofs -f app_api` {Log for this service}

## Redeploy
Rebuild with new tag, update stack.yml with new tag, then:
  - `docker stack deploy -c stack.yml app` {same}
  - `docker stack ps app` {watch containers update live}

## Test self healing
When services are running:

- `docker stop <container: app_api.2.83h7y29q19vec4l3d7m6r2j2d>` {Running task goes to shutdown state, a new one auto starts}

## Rollback (manual)
-  `docker service update --rollback app_api`

## Mental model
On a microservice based ecommerce platfrom, services/components like home, checkout, cart, etc are seperate services, each with their own desired state(like replica). Grouping those related services together is a stack.
