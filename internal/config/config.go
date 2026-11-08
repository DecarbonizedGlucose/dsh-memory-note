package config

import (
	"encoding/json"
	"os"
	"strings"

	"github.com/DecarbonizedGlucose/dsh-memory-note/internal/storage"
)

type Config struct {
	Embedding EmbeddingConfig `json:"embedding"`
	Search    SearchConfig    `json:"search"`
}

type EmbeddingConfig struct {
	BaseURL string `json:"base_url"`
	Model   string `json:"model"`
	APIKey  string `json:"api_key,omitempty"`
}

type SearchConfig struct {
	VecWeight  float64 `json:"vec_weight"`
	BM25Weight float64 `json:"bm25_weight"`
}

func (c EmbeddingConfig) Enabled() bool {
	return strings.TrimSpace(c.Model) != "" && strings.TrimSpace(c.BaseURL) != ""
}

func Default() Config {
	return Config{
		Embedding: EmbeddingConfig{},
		Search: SearchConfig{
			VecWeight:  0.6,
			BM25Weight: 0.4,
		},
	}
}

func DefaultJSON() []byte {
	raw, _ := json.MarshalIndent(Default(), "", "  ")
	return append(raw, '\n')
}

func Load(storeRoot string) Config {
	cfg := Default()
	if storeRoot != "" {
		if raw, err := os.ReadFile(storage.ConfigFile(storeRoot)); err == nil {
			_ = json.Unmarshal(raw, &cfg)
		}
	}
	if cfg.Search.VecWeight <= 0 && cfg.Search.BM25Weight <= 0 {
		cfg.Search.VecWeight = 0.6
		cfg.Search.BM25Weight = 0.4
	}
	return cfg
}
