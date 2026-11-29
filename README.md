# PT Subs Translator

Addon de legendas para Stremio, em desenvolvimento. Pesquisa legendas em OpenSubtitles e SubDL e disponibiliza tradução automática para português.

## Publicação no Cloudflare Workers

1. No Cloudflare, abre **Workers & Pages** e cria um Worker chamado `pt-subs-translator`.
2. Liga o repositório GitHub `pneves74-cloud/pt-subs-translator` ao Worker, ou usa a opção de importar um repositório Git.
3. Confirma que o ficheiro de entrada é `worker.js`.
4. Em **Settings → Variables and Secrets**, adiciona os segredos:
   - `OPENSUBTITLES_API_KEY`
   - `SUBDL_API_KEY`
5. Faz o deploy.

O ficheiro `wrangler.toml` contém a configuração base do Worker.

## Endpoints

- `/manifest.json`
- `/subtitles/movie/{imdb}.json`
- `/subtitles/series/{imdb}:{season}:{episode}.json`

Depois do deploy, o manifesto do addon deverá ficar disponível em:

`https://NOME-DO-WORKER.workers.dev/manifest.json`

## Estado

Projeto experimental. Ainda é necessário validar a pesquisa, a obtenção dos ficheiros e a tradução no Stremio. A tradução usa um serviço público não oficial e pode estar sujeita a limites ou indisponibilidade.

Não publiques nem partilhes as chaves API.