CREATE FUNCTION remoteops.parser_accept_plpgsql_body()
RETURNS integer
LANGUAGE plpgsql
AS $function_body$
BEGIN
  RETURN 1;
END
$function_body$;
