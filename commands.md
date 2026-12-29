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
