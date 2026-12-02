NAME:=audio_farble
XPI:=dist/$(NAME).xpi
SALT:=salt.txt
.PHONY: build test clean
build: $(XPI)
$(SALT):
	openssl rand -hex 16 > $@
$(XPI): manifest.json siphash.js inject.js $(SALT)
	rm -rf build; mkdir -p build dist
	cp manifest.json siphash.js build/
	sed "s/__SALT__/$$(cat $(SALT))/" inject.js > build/inject.js
	cd build && zip -q -r -FS ../$(XPI) . -x '.*'
	@echo built $(XPI)
test:
	node --test test/*.test.mts
	node test/e2e.mts
clean:
	rm -rf build dist
