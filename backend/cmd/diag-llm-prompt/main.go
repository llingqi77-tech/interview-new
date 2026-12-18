package main

import (
	"encoding/json"
	"interview/backend/internal/llmroute"
	"interview/backend/internal/prompts"
	"log"
	"os"
)

func main() {
	if len(os.Args) != 3 {
		log.Fatal("usage: diag-llm-prompt case.json prompt.txt")
	}
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	var payload map[string]any
	if err = json.Unmarshal(raw, &payload); err != nil {
		log.Fatal(err)
	}
	card := llmroute.ResolveReplyCard(payload)
	if card == nil {
		log.Fatal("invalid candidate")
	}
	reply := llmroute.BuildReplyPayload(payload, card)
	if err = os.WriteFile(os.Args[2], []byte(prompts.BuildReplyPrompt(reply)), 0600); err != nil {
		log.Fatal(err)
	}
}
