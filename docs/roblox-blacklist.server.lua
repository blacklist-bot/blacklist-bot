-- Place this script in ServerScriptService.
-- It reads the public blacklist snapshot published by the Discord bot.

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")

-- This is the current public snapshot URL for this repository.
local BLACKLIST_URL = "https://blacklist-bot.github.io/blacklist-bot/blacklist-data.json"
local REFRESH_SECONDS = 60

local deniedUsernames = {}

local function normalizeUsername(username)
	return string.lower(string.gsub(tostring(username or ""), "^%s+", ""):gsub("%s+$", ""))
end

local function refreshBlacklist()
	local ok, response = pcall(function()
		return HttpService:GetAsync(BLACKLIST_URL, true)
	end)
	if not ok then
		warn("Could not refresh Roblox blacklist:", response)
		return
	end

	local decodedOk, data = pcall(function()
		return HttpService:JSONDecode(response)
	end)
	if not decodedOk or type(data) ~= "table" or type(data.entries) ~= "table" then
		warn("Could not decode Roblox blacklist snapshot")
		return
	end

	local nextDenied = {}
	for _, entry in ipairs(data.entries) do
		local username = normalizeUsername(entry.robloxUsername)
		if username ~= "" then
			nextDenied[username] = true
		end
	end
	deniedUsernames = nextDenied

	for _, player in ipairs(Players:GetPlayers()) do
		local username = normalizeUsername(player.Name)
		if deniedUsernames[username] then
			player:Kick("You are currently on the server blacklist.")
		end
	end
end

Players.PlayerAdded:Connect(function(player)
	if deniedUsernames[normalizeUsername(player.Name)] then
		player:Kick("You are currently on the server blacklist.")
	end
end)

refreshBlacklist()

while true do
	task.wait(REFRESH_SECONDS)
	refreshBlacklist()
end
