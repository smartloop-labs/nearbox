PORT ?= 8000

.PHONY: serve

# Serve the website locally: make serve (or make serve PORT=9000)
serve:
	@echo "tapetum site on http://localhost:$(PORT)"
	python3 -m http.server $(PORT) --bind 127.0.0.1 --directory site
